// 分批搶購的結算重算：必須與 FairTicketSales.settleBatch 完全相同。
// 任何人都能用鏈上事件（Ordered 的順序、BatchRandomness 的亂數）重算出誰拿到票。
const { solidityPackedKeccak256 } = require("ethers");

/** 本批亂數 = keccak256(錨定區塊雜湊, 活動編號, 批次) */
function batchRandomness(blockHash, eventId, batch) {
  return solidityPackedKeccak256(["bytes32", "uint256", "uint32"], [blockHash, eventId, batch]);
}

/** 與合約相同的 Fisher–Yates：位置 i 與 i + keccak(r, i) % (n - i) 交換 */
function shuffleBatch(items, randomness) {
  const a = [...items];
  const n = a.length;
  for (let i = 0; i < n; i++) {
    const j = i + Number(BigInt(solidityPackedKeccak256(["bytes32", "uint256"], [randomness, i])) % BigInt(n - i));
    if (j !== i) [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 重算一個批次：orders 依 Ordered 事件順序，stock 為結算前各票區剩餘張數（含候補池中的票）。
 * 只有一筆訂單時合約不洗牌。回傳洗牌後的順序與成交／退款名單（不含每人上限的邊界情況）。
 */
function replayBatch(orders, randomness, stock) {
  const left = { ...stock };
  const order = orders.length > 1 ? shuffleBatch(orders, randomness) : [...orders];
  const filled = [];
  const refunded = [];
  for (const o of order) {
    if ((left[o.zone] || 0) >= o.qty) {
      left[o.zone] -= o.qty;
      filled.push(o);
    } else refunded.push(o);
  }
  return { order, filled, refunded };
}

module.exports = { batchRandomness, shuffleBatch, replayBatch };
