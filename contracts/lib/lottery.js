// 鏈下重算抽選結果（規格書第 11.4 節），供測試與公開驗證腳本（LT-8）共用。
const { solidityPackedKeccak256 } = require("ethers");

/** R = keccak256(seed, blockhash(drawBlock)) */
function computeRandomness(seed, blockHash) {
  return solidityPackedKeccak256(["bytes32", "bytes32"], [seed, blockHash]);
}

/**
 * Fisher–Yates：for i in 0..n-1: j = i + uint(keccak256(R, i)) mod (n − i); swap(i, j)
 * @param {Array} items 登記順序（Registered 事件的 position 由小到大）
 * @returns {Array} 抽選後順序：前 supply 名中籤，其餘依序為候補
 */
function shuffle(items, randomness) {
  const q = items.slice();
  const n = BigInt(q.length);
  for (let i = 0n; i < n; i++) {
    const h = BigInt(solidityPackedKeccak256(["bytes32", "uint256"], [randomness, i]));
    const j = i + (h % (n - i));
    if (j !== i) [q[Number(i)], q[Number(j)]] = [q[Number(j)], q[Number(i)]];
  }
  return q;
}

const NONE = 255;

/**
 * 依志願配位（與合約 _allocate 相同）：依抽選後順序，第一志願有名額就配，否則第二志願，都沒有就候補。
 * @param {Array<{pref1:number, pref2:number}>} order 抽選後順序（pref2 = 255 表示沒有）
 * @param {number[]} supplies 各票區張數
 * @returns {number[]} 每個位置配到的票區（255 = 候補）
 */
function allocate(order, supplies) {
  const used = supplies.map(() => 0);
  return order.map(({ pref1, pref2 }) => {
    if (used[pref1] < supplies[pref1]) return used[pref1]++, pref1;
    if (pref2 !== NONE && used[pref2] < supplies[pref2]) return used[pref2]++, pref2;
    return NONE;
  });
}

module.exports = { computeRandomness, shuffle, allocate, NONE };
