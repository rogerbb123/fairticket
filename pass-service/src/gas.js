// 平台錢包送合約交易時多留手續費額度。
// ME 測試網實測（2026-11-25）：估算當下和送出時的狀態只差一筆交易（同一批多一筆訂單），用量就超過估計值，
// 交易用光額度後失敗（收據的 gasUsed 剛好等於估計值）。代付、自動結算、候補配對、紅隊演練都經過這裡。
const BUFFER_NUM = 3n; // 估計值 × 1.5
const BUFFER_DEN = 2n;
const MAX_GAS = 25_000_000n; // 不超過一般區塊上限（Hardhat 預設 3,000 萬）

/** 回傳「估計值 × 1.5」的手續費額度（上限 MAX_GAS） */
async function bufferedGas(method, args, overrides = {}) {
  const est = await method.estimateGas(...args, overrides);
  const padded = (est * BUFFER_NUM) / BUFFER_DEN;
  return padded > MAX_GAS ? MAX_GAS : padded;
}

/** 呼叫合約的寫入函式，手續費額度多留 50%。用法：send(ft.settleBatch, [id, steps]) */
async function send(method, args, overrides = {}) {
  return method(...args, { ...overrides, gasLimit: await bufferedGas(method, args, overrides) });
}

module.exports = { send, bufferedGas, MAX_GAS };
