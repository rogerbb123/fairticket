// DM-3：真實時間重播的純函式與交易日誌；日誌不保存簽章或私鑰。
const fs = require('fs');
const path = require('path');
const { keccak256 } = require('ethers');
function compress(value, maximum, window) {
  if (![value, maximum, window].every(Number.isFinite) || maximum <= 0 || window <= 0) throw Error('時間參數無效');
  return Math.floor(Math.max(0, Math.min(value, maximum)) * window / maximum);
}
function scale(value, price, original) {
  if (BigInt(original) <= 0n || BigInt(price) <= 0n) throw Error('票價無效');
  return BigInt(value) * BigInt(price) / BigInt(original);
}
function validateNetwork(name, chainId) {
  if (!((name === 'localhost' && BigInt(chainId) === 31337n) || (name === 'metestnetdemo' && BigInt(chainId) === 400n))) throw Error('只允許體驗測試網與本機鏈');
}
function estimateTransactions(sc) {
  const buyers = sc.actors.filter(a => a.transfer).length;
  return 10 + sc.funders.length * 2 + sc.actors.reduce((n, a) => n + a.fundings.length + 7 + (a.transfer ? 4 : 0) + (a.sweep ? 2 : 0), 0) + buyers * 2;
}
function limits(chainId, sc) {
  const transactions = estimateTransactions(sc);
  if (BigInt(chainId) === 400n && (sc.actors.length > 60 || transactions > 500)) throw Error('超過測試網人數或交易數上限');
  return transactions;
}
function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(temp, 0o600); fs.renameSync(temp, file); fs.chmodSync(file, 0o600);
}
function receiptComplete(receipt) { return !!receipt && Number(receipt.status) === 1; }
function matchesIntent(tx, action, address) {
  return tx && tx.from.toLowerCase() === address.toLowerCase() && tx.nonce === action.nonce &&
    action.to?.toLowerCase() === tx.to?.toLowerCase() && String(tx.value) === action.value &&
    action.dataHash === keccak256(tx.data || '0x');
}
async function recoverReceipt(provider, action, address) {
  if (action.hash) {
    const tx = await provider.getTransaction(action.hash);
    if (tx && !matchesIntent(tx, action, address)) throw Error('交易意圖不一致');
    return await provider.getTransactionReceipt(action.hash) || await provider.waitForTransaction(action.hash, 1, 180000);
  }
  const last = await provider.getBlockNumber();
  for (let b = action.block; b <= last; b++) {
    const block = await provider.getBlock(b, true);
    for (const hash of block.transactions) {
      const tx = await provider.getTransaction(hash);
      if (tx && tx.from.toLowerCase() === address.toLowerCase() && tx.nonce === action.nonce) {
        if (!matchesIntent(tx, action, address)) throw Error('流水號已被其他交易使用');
        action.hash = tx.hash;
        return provider.getTransactionReceipt(tx.hash);
      }
    }
  }
  if (await provider.getTransactionCount(address, 'pending') > action.nonce) throw Error('交易尚未確認');
  return null;
}
async function parallel(items, concurrency, run) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) throw Error('並行數無效');
  let cursor = 0, error;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!error && cursor < items.length) { const item = items[cursor++]; try { await run(item); } catch (e) { error = e; } }
  }));
  if (error) throw error;
}
module.exports = { compress, scale, validateNetwork, estimateTransactions, limits, saveState, receiptComplete, parallel, matchesIntent, recoverReceipt };
