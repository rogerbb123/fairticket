import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { isId, parseTicketId } from "../src/lib/ids.js";
import { explainError, explainTransactionError, uncertainTransaction } from "../src/lib/errors.js";
import { orderSeatStates } from "../src/lib/orderSeats.js";

test("網址僅接受正整數，票號不能截取混雜字串中的數字", () => {
  for (const value of ["12", "000012"]) assert.equal(isId(value), true);
  for (const value of ["12", "000012", "No.000012", "no.12", "#12"]) assert.equal(parseTicketId(value), "12");
  for (const value of ["票12", "abc12", "12abc", "1.5", "-12", "0", "No.0"]) assert.equal(parseTicketId(value), null);
  for (const value of ["abc", "1.5", "-1", "0", "1e2", "", "9007199254740992"]) assert.equal(isId(value), false);
});

test("預估拒絕與送出後斷線有不同說明，限購依購票情境顯示", () => {
  assert.equal(explainTransactionError({ code: "NETWORK_ERROR" }), uncertainTransaction);
  assert.equal(explainTransactionError({ code: "TIMEOUT" }), uncertainTransaction);
  assert.equal(explainTransactionError({ code: "ERROR", status: 503 }), uncertainTransaction);
  assert.notEqual(explainTransactionError({ code: "SERVER_ERROR", action: "estimateGas" }), uncertainTransaction);
  assert.notEqual(explainTransactionError({ code: "SERVER_ERROR", info: { payload: { method: "eth_call" } } }), uncertainTransaction);
  assert.equal(explainError({ code: "CALL_EXCEPTION" }), "這個操作被合約拒絕，請重新整理後再試");
  assert.equal(explainError({ revert: { name: "ERC721NonexistentToken" } }), "找不到這張票");
  const limit = { revert: { name: "LimitReached" } };
  assert.equal(explainError(limit, null, "purchase"), "已達這場活動的每人限購張數（同一個 ME ID 跨錢包合計）");
  assert.match(explainError(limit), /轉讓/);
});

test("同票區多筆訂單分別追蹤持有狀態，支援重用不連續票號", () => {
  const orders = [1, 2].map((batch) => ({ state: "filled", zone: 0, qty: 2, batch, nullifier: "本人" }));
  const filled = orders.map((o, i) => ({ args: o, transactionHash: "交易", index: i * 10 + 9 }));
  const claimed = [20, 2, 35, 7].map((tokenId, i) => ({
    transactionHash: "交易", index: Math.floor(i / 2) * 10 + i % 2, args: { tokenId },
  }));
  assert.deepEqual(orderSeatStates(orders, filled, claimed, [{ tokenId: 35 }, { tokenId: 7 }]), ["gone", "held"]);
  assert.deepEqual(orderSeatStates(orders, filled, claimed, [{ tokenId: 20 }, { tokenId: 7, refunded: true }]), ["partial", "gone"]);
  assert.deepEqual(orderSeatStates(orders, [], claimed, []), [null, null]);
});

test("API 設定十五秒逾時、拒絕非 JSON 成功回應並補上空陣列", async (t) => {
  const compiled = await build({
    entryPoints: [new URL("../src/lib/api.js", import.meta.url).pathname],
    bundle: true, write: false, format: "esm",
    plugins: [{ name: "測試設定", setup(b) {
      b.onResolve({ filter: /^\.\/config$/ }, () => ({ path: "設定", namespace: "測試" }));
      b.onLoad({ filter: /.*/, namespace: "測試" }, () => ({ contents: 'export const PASS_URL = "https://本機測試"; export const AI_URL = "https://本機測試/ai";' }));
    } }],
  });
  const api = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));
  let timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { timeout = ms; return new AbortController().signal; });
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.ok(options.signal);
    return new Response("{}");
  });
  assert.deepEqual(await api.listEventMeta(), []);
  assert.equal(timeout, 15000);
  fetchMock.mock.mockImplementation(async () => new Response("<html>服務維護中</html>"));
  await assert.rejects(api.getConfig(), /服務回應格式不正確/);
  fetchMock.mock.mockImplementation(async () => { throw new DOMException("逾時", "TimeoutError"); });
  await assert.rejects(api.getConfig(), /連線逾時，請稍後再試/);
  fetchMock.mock.mockImplementation(async () => ({ json: async () => { throw new DOMException("逾時", "AbortError"); } }));
  await assert.rejects(api.getConfig(), /連線逾時，請稍後再試/);
});
