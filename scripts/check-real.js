// ID-4／T-08：真身分結果只讀驗證；不輸出 ME ID 或完整匿名代號。
const fs = require('fs');
const path = require('path');
const { Contract, FetchRequest, JsonRpcProvider, getAddress } = require('ethers');
// ME 測試網的 HTTPS 閘道會擋沒有 User-Agent 的請求（403），ethers 在 Node 預設不帶（2026-11-28 實測）
const rpcReq = (url) => { const r = new FetchRequest(url); r.setHeader("user-agent", "FairTicket"); return r; };
const { mergeAbi } = require('../contracts/lib/deploy');
const { meHubIdentity } = require('../pass-service/src/identity');
const { meToHex } = require('../pass-service/src/bech32');
const { ROOT, loadEnvironment } = require('./check-testnet');
async function queryLogs(contract, filter, from, to) {
  if (!Number.isSafeInteger(from) || from < 0) throw Error('部署區塊無效');
  const out = [];
  for (let block = from; block <= to; block += 10000) out.push(...await contract.queryFilter(filter, block, Math.min(block + 9999, to)));
  return out;
}
async function checkReal({ eventId, addresses, same = [], deployment, provider, contract: ft, fetchImpl = fetch, env = {}, identity, log = console.log }) {
  let failures = 0;
  const assert = (ok, label) => { log(`${ok ? '✓' : '✗'} ${label}`); if (!ok) failures++; };
  if (String((await provider.getNetwork()).chainId) !== String(deployment.chainId)) throw Error('網路不符');
  const last = await provider.getBlockNumber();
  const names = ['Registered', 'Ordered', 'QueueJoined', 'TicketClaimed', 'OrderFilled', 'TicketMatched', 'TicketTransferred'];
  const events = {};
  for (const name of names) events[name] = await queryLogs(ft, ft.filters[name](eventId), Number(deployment.deployBlock), last);
  const registered = new Set(), wallets = new Map(), tokens = new Set(), purchases = new Map();
  const add = (n, w) => { const set = wallets.get(n) || new Set(); set.add(w.toLowerCase()); wallets.set(n, set); };
  for (const name of ['Registered', 'Ordered', 'QueueJoined']) for (const { args: a } of events[name]) { registered.add(a.wallet.toLowerCase()); add(a.nullifier, a.wallet); }
  for (const name of ['TicketClaimed', 'OrderFilled', 'TicketMatched']) for (const { args: a } of events[name]) {
    add(a.nullifier, a.wallet || a.buyer);
    const qty = Number(a.qty || 1); purchases.set(a.nullifier, (purchases.get(a.nullifier) || 0) + qty);
    for (let i = 0; i < qty; i++) tokens.add(String(BigInt(a.firstTokenId ?? a.tokenId) + BigInt(i)));
  }
  for (const { args: a } of events.TicketTransferred) { add(a.fromNullifier, a.from); add(a.toNullifier, a.to); }
  const held = new Map();
  for (const id of tokens) {
    const ticket = await ft.tickets(id);
    if (ticket.inPool || ticket.refunded) continue;
    const owner = (await ft.ownerOf(id)).toLowerCase(); held.set(owner, (held.get(owner) || 0) + 1);
  }
  assert([...wallets.values()].every(set => set.size <= 1), '匿名代號未跨錢包重複');
  const [info] = await ft.getEventInfo(eventId);
  assert([...purchases.values()].every(n => n <= Number(info.maxPerPerson)), '每個匿名代號累計購票未超過上限');
  const service = identity || meHubIdentity({ restUrl: env.ME_HUB_REST_URL || 'https://beta-hub-1317.explorer-testnet.me', minLevel: env.ME_KYC_MIN_LEVEL || 'KYC_LEVEL_TWO', fetchImpl });
  for (const address of addresses) {
    const w = address.toLowerCase();
    try {
      const id = await service.lookup(address);
      const aliases = [...wallets].filter(([, set]) => set.has(w)).map(([n]) => n.slice(0, 8));
      log(`${address}：ME ID ${id.hasMeId ? '有' : '沒有'}；${id.kycVerified ? '達標' : '未達'}；登記／下單 ${registered.has(w) ? '有' : '沒有'}；匿名代號 ${aliases.join('、') || '無'}；持票 ${held.get(w) || 0}`);
      assert(id.kycVerified || (!registered.has(w) && !held.get(w)), `${address} 未達標時沒有登記或票`);
    } catch { assert(false, `${address} 身分查詢階段失敗`); }
  }
  for (const [a, b] of same) assert(Number(registered.has(a.toLowerCase())) + Number(registered.has(b.toLowerCase())) <= 1, `${a}、${b} 同人最多一個錢包登記`);
  return failures;
}
const normalize = a => getAddress(a.startsWith('me1') ? meToHex(a) : a);
if (require.main === module) (async () => {
  loadEnvironment();
  const args = process.argv.slice(2), eventId = args.shift(), addresses = [], same = [];
  if (!/^\d+$/.test(eventId || '')) throw Error();
  while (args.length) { const a = args.shift(); if (a === '--same') { const pair = (args.shift() || '').split(',').map(normalize); if (pair.length !== 2 || pair[0] === pair[1]) throw Error(); same.push(pair); addresses.push(...pair); } else addresses.push(normalize(a)); }
  if (!addresses.length) throw Error();
  const deployment = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments/metestnet.json')));
  const abi = mergeAbi(...['FairTicket', 'FairTicketSales', 'FairTicketRelay'].map(n => JSON.parse(fs.readFileSync(path.join(ROOT, `contracts/artifacts/contracts/${n}.sol/${n}.json`))).abi));
  const provider = new JsonRpcProvider(rpcReq(process.env.ME_EVM_RPC_URL || 'https://beta-hub-8545.explorer-testnet.me'));
  try { process.exitCode = await checkReal({ eventId, addresses: [...new Set(addresses)], same, deployment, provider, contract: new Contract(deployment.address, abi, provider), env: process.env }) ? 1 : 0; }
  finally { provider.destroy(); }
})().catch(() => { console.error('✗ 真身分驗證設定或鏈上查詢階段失敗'); process.exitCode = 1; });
module.exports = { checkReal, queryLogs };
