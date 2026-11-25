// 平台錢包送交易時多留手續費額度（2026-11-25 ME 測試網：估計值剛好用光就失敗）
const test = require("node:test");
const assert = require("node:assert/strict");
const { send, bufferedGas, MAX_GAS } = require("../src/gas");

function fakeMethod(estimate) {
  const calls = [];
  const m = async (...args) => { calls.push(args); return { hash: "0x1" }; };
  m.estimateGas = async (...args) => { m.estimated = args; return estimate; };
  m.calls = calls;
  return m;
}

test("手續費額度＝估計值 × 1.5，送出時帶上原本的參數與 value", async () => {
  const m = fakeMethod(137774n);
  await send(m, [5, 0, 1], { value: 10n });
  assert.deepEqual(m.estimated, [5, 0, 1, { value: 10n }]);
  assert.deepEqual(m.calls[0], [5, 0, 1, { value: 10n, gasLimit: 206661n }]);
});

test("額度不超過區塊上限", async () => {
  assert.equal(await bufferedGas(fakeMethod(24_000_000n), []), MAX_GAS);
});

test("估算失敗（合約會拒絕）時不送出", async () => {
  const m = fakeMethod(0n);
  m.estimateGas = async () => { throw new Error("execution reverted"); };
  await assert.rejects(send(m, [1]), /execution reverted/);
  assert.equal(m.calls.length, 0);
});
