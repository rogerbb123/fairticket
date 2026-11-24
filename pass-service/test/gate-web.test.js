// 前端 web/src/lib/gate.js 的離線分流規則（CK-5、紅隊總表 E-11）
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");

const load = () => import(pathToFileURL(path.join(__dirname, "..", "..", "web", "src", "lib", "gate.js")).href);

test("E-11：兩個入口時 1 號放單號、2 號放雙號，同一張票只有一個入口能離線放行", async () => {
  const { offlineLaneOf, offlineLaneAllows } = await load();
  for (const id of [1, 3, 15, 99]) assert.equal(offlineLaneOf(id, 2), 1);
  for (const id of [2, 4, 16, 100]) assert.equal(offlineLaneOf(id, 2), 2);
  for (const lanes of [2, 3, 5, 20]) {
    for (let id = 1; id <= 60; id++) {
      const ok = Array.from({ length: lanes }, (_, i) => offlineLaneAllows({ tokenId: id, companion: false }, i + 1, lanes));
      assert.equal(ok.filter(Boolean).length, 1, `票 #${id}、${lanes} 個入口`);
      assert.equal(ok.indexOf(true) + 1, offlineLaneOf(id, lanes));
    }
  }
});

test("只有一個入口（或沒設定）時不分流；陪同票任何入口都能放行", async () => {
  const { offlineLaneAllows } = await load();
  for (const lanes of [1, 0, undefined, "abc"]) assert.equal(offlineLaneAllows({ tokenId: 8, companion: false }, 1, lanes), true);
  assert.equal(offlineLaneAllows({ tokenId: 8, companion: true }, 1, 2), true);
  assert.equal(offlineLaneAllows({ tokenId: 8, companion: false }, 1, 2), false);
});

test("入口設定值會被限制在合理範圍", async () => {
  const { normalizeLanes } = await load();
  assert.deepEqual(normalizeLanes(3, 2), { lane: 2, lanes: 2 });
  assert.deepEqual(normalizeLanes(0, 0), { lane: 1, lanes: 1 });
  assert.deepEqual(normalizeLanes("2", "50"), { lane: 2, lanes: 20 });
  assert.deepEqual(normalizeLanes(undefined, undefined), { lane: 1, lanes: 1 });
});
