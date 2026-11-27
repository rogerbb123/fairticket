// C-2／W2c：搶票報告共用邏輯；公開輸出只挑選允許的欄位。
const fs = require('fs');
const path = require('path');
const { randomBytes, hexlify } = require('ethers');
const { replayBatch, batchRandomness } = require('./batch');
const UNIT = 10n ** 10n;
const up = value => (BigInt(value) + UNIT - 1n) / UNIT * UNIT;
const down = value => BigInt(value) <= 0n ? 0n : BigInt(value) / UNIT * UNIT;
const kinds = ['bot', 'sim', 'late', 'real'];
const key = wallet => wallet.toLowerCase();

function summarize(people, ordered, filled, refunded) {
  const known = new Map(people.map(p => [key(p.wallet), p]));
  const rows = new Map(people.map(p => [key(p.wallet), {
    id: p.id, kind: p.kind, wallet: p.wallet, pressAt: p.pressAt ?? null,
    txHash: p.txHash ?? null, block: p.block ?? null, blockAt: p.blockAt ?? null,
    batch: null, status: 'failed', firstTokenId: null, error: p.error || '沒有成功下單紀錄',
  }]));
  const wins = new Map(filled.map(l => [key(l.args.wallet), l]));
  const refunds = new Set(refunded.map(l => key(l.args.wallet)));
  for (const l of ordered) {
    const wallet = l.args.wallet, k = key(wallet), p = known.get(k);
    if (!wins.has(k) && !refunds.has(k)) throw Error('訂單尚未完成結算');
    rows.set(k, {
      id: p?.id || `real-${[...rows.values()].filter(r => r.kind === 'real').length}`,
      kind: p?.kind || 'real', wallet, pressAt: p?.pressAt ?? null,
      txHash: l.transactionHash, block: l.blockNumber, blockAt: l.blockAt,
      batch: Number(l.args.batch) + 1, status: wins.has(k) ? 'filled' : 'refunded',
      firstTokenId: wins.has(k) ? Number(wins.get(k).args.firstTokenId) : null, error: null,
    });
  }
  const participants = [...rows.values()];
  const batches = [...new Set(participants.filter(p => p.batch !== null).map(p => p.batch))].sort((a, b) => a - b).map(batch => ({
    batch, orders: participants.filter(p => p.batch === batch).length,
    filled: participants.filter(p => p.batch === batch && p.status === 'filled').length,
  }));
  return { participants, batches };
}

function simulate(participants, ordered, supply, eventId, runs = 2000, random = () => hexlify(randomBytes(32))) {
  const first = ordered.filter(l => Number(l.args.batch) === 0).map(l => ({ wallet: l.args.wallet, zone: Number(l.args.zone), qty: Number(l.args.qty) }));
  const group = new Map(participants.map(p => [key(p.wallet), p.kind]));
  const counts = Object.fromEntries(kinds.map(k => [k, first.filter(o => group.get(key(o.wallet)) === k).length]));
  const wins = Object.fromEntries(kinds.map(k => [k, 0]));
  for (let i = 0; i < runs; i++) {
    const result = replayBatch(first, batchRandomness(random(), eventId, 0), { 0: supply });
    for (const o of result.filled) wins[group.get(key(o.wallet))]++;
  }
  return { runs, batch: 1, winRate: Object.fromEntries(kinds.map(k => [k, counts[k] ? wins[k] / (runs * counts[k]) : 0])) };
}

async function queryEvents(ft, eventId, from, to) {
  const result = {};
  for (const name of ['Ordered', 'OrderFilled', 'OrderRefunded']) {
    result[name] = [];
    for (let start = from; start <= to; start += 10000) result[name].push(...await ft.queryFilter(ft.filters[name](eventId), start, Math.min(to, start + 9999)));
  }
  return result;
}

function summarizeFlood(flood) {
  if (!flood?.count) return null;
  const included = flood.txs.filter(tx => tx.block != null);
  const times = included.map(tx => tx.blockAt);
  return { count: flood.count, sent: flood.txs.filter(tx => tx.sent).length, included: included.length,
    firstBlockAt: times.length ? Math.min(...times) : null, lastBlockAt: times.length ? Math.max(...times) : null,
    blocks: new Set(included.map(tx => tx.block)).size };
}

async function report({ ft, provider, dep, people, source, network, chainId, eventId, saleStart, batchSecs, supply, priceMec, flood }) {
  const logs = await queryEvents(ft, eventId, dep.deployBlock, await provider.getBlockNumber());
  const blocks = new Map();
  for (const l of logs.Ordered) {
    if (!blocks.has(l.blockNumber)) blocks.set(l.blockNumber, (await provider.getBlock(l.blockNumber)).timestamp);
    l.blockAt = blocks.get(l.blockNumber) - saleStart;
  }
  const summary = summarize(people, logs.Ordered, logs.OrderFilled, logs.OrderRefunded);
  const sample = summary.participants.find(p => p.kind === 'sim' && p.status === 'filled');
  return { source, network, chainId: Number(chainId), contract: dep.address, eventId, generatedAt: new Date().toISOString(),
    saleStart, batchSecs, supply, priceMec, ...summary, flood: summarizeFlood(flood), simulation: simulate(summary.participants, logs.Ordered, supply, eventId),
    sampleTicket: sample ? { tokenId: sample.firstTokenId, holder: sample.wallet } : null };
}
// Hardhat 的 provider 沒有實作 waitForTransaction，使用收據輪詢支援測試網待確認交易。
async function waitReceipt(provider, hash, timeout = 120000, interval = 500) {
  const started = Date.now();
  do {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt) return receipt;
    await new Promise(resolve => setTimeout(resolve, interval));
  } while (Date.now() - started < timeout);
  throw Error('交易仍待確認，請稍後接續');
}
function writeReport(file, result) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n');
}
module.exports = { UNIT, up, down, summarize, summarizeFlood, simulate, queryEvents, report, writeReport, waitReceipt };
