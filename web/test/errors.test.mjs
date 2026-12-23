import test from "node:test";
import assert from "node:assert/strict";
import { explainError, plainMessage } from "../src/lib/errors.js";

test("ethers 把伺服器回應串進英文錯誤時，不把整段原文給使用者看", () => {
  const e = Object.assign(new Error('exceeded maximum retry limit (request={  }, info={ "responseBody": "{\\"message\\":\\"請稍後再試\\"}" }, code=SERVER_ERROR, version=6.17.0)'), { code: "SERVER_ERROR" });
  assert.equal(plainMessage(e), null);
  assert.equal(explainError(e), "網路忙碌或操作失敗，請稍後再試（錯誤代碼 SERVER_ERROR）");
});

test("本來就是中文的錯誤照原文顯示", () => {
  assert.equal(explainError(new Error("找不到這場活動")), "找不到這場活動");
});
