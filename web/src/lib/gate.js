// 離線分流（CK-5、紅隊總表 E-11）：兩個入口同時離線時看不到彼此的紀錄，同一張票可能各放行一次。
// 解法：每支驗票手機設定「第幾號入口／共幾個入口」，離線時只放行分配給自己的票號；連線時不分流。
// 共 2 個入口時：1 號入口放單號、2 號入口放雙號。

/** 票號 tokenId 離線時應該走第幾號入口（1 起算）；lanes ≤ 1 表示不分流 */
export function offlineLaneOf(tokenId, lanes) {
  const n = Number(lanes);
  if (!Number.isInteger(n) || n <= 1) return 1;
  return ((Number(tokenId) - 1) % n) + 1;
}

/**
 * 這支手機（第 lane 號入口，共 lanes 個）離線時能不能放行這張票。
 * 陪同票不分流：要跟本人走同一個入口，而它的票號不一定和本人的相鄰（可能是候補池配到的票）。
 * 陪同票只出現在無障礙席、不能指定轉讓，被拿去兩個入口重複使用的風險很低。
 */
export function offlineLaneAllows({ tokenId, companion }, lane, lanes) {
  const n = Number(lanes);
  if (!Number.isInteger(n) || n <= 1 || companion) return true;
  return offlineLaneOf(tokenId, n) === Number(lane);
}

/** 設定值檢查：入口總數 1～20、入口編號 1～總數 */
export function normalizeLanes(lane, lanes) {
  const total = Math.min(20, Math.max(1, Math.trunc(Number(lanes)) || 1));
  const mine = Math.min(total, Math.max(1, Math.trunc(Number(lane)) || 1));
  return { lane: mine, lanes: total };
}
