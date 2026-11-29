// 前端 web/src/lib/signing.js 與 contracts/lib/signing.js 的格式必須一致（CLAUDE.md「簽章格式三處一致」）
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");
const { Wallet } = require("ethers");
const lib = require("../../contracts/lib/signing");

const CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const load = () => import(pathToFileURL(path.join(__dirname, "..", "..", "web", "src", "lib", "signing.js")).href);

test("入場碼與入場金鑰授權的雜湊和合約端一致", async () => {
  const web = await load();
  const f = { tokenId: 7n, window: 123, chainId: 400, contract: CONTRACT };
  assert.equal(web.checkInHash(f), lib.checkInHash(f));
  const k = { tokenId: 7n, entryKey: Wallet.createRandom().address, validUntil: 1800000000, chainId: 400, contract: CONTRACT };
  assert.equal(web.entryKeyHash(k), lib.entryKeyHash(k));
  assert.equal(web.MAX_ENTRY_KEY_TTL, lib.MAX_ENTRY_KEY_TTL);
});

test("申請通行證的本人證明：前端與身分驗證服務的文字相同，期限在服務允許範圍內", async () => {
  const web = await load();
  const svc = require("../src/signing");
  const a = Wallet.createRandom().address;
  assert.equal(web.passAuthMessage(a, 1800000000, "synthetic-real", CONTRACT), svc.passAuthMessage(a, 1800000000, "synthetic-real", CONTRACT));
  assert.notEqual(web.passAuthMessage(a, 1800000000, "synthetic-real", CONTRACT),
    web.passAuthMessage(a, 1800000000, "synthetic-demo", CONTRACT));
  assert.ok(web.PASS_AUTH_TTL <= svc.PASS_AUTH_MAX_SEC);
});

test("FT2 入場碼：編碼、解碼與驗票端還原持票人", async () => {
  const web = await load();
  const holder = Wallet.createRandom();
  const key = Wallet.createRandom();
  const now = 1800000000;
  const base = { tokenId: 42n, chainId: 400, contract: CONTRACT };
  const validUntil = now + 600;
  const auth = await web.signEntryKeyAuth(holder, { ...base, entryKey: key.address, validUntil });
  const text = await web.signEntryCodeWithKey(key, { ...base, window: web.windowOf(now), validUntil, auth });
  const code = web.decodeEntryCode(text);
  assert.equal(code.v, 2);
  assert.equal(web.recoverEntryHolder(code, { chainId: 400, contract: CONTRACT, now }).holder, holder.address);
  // 過期、期限過長、被竄改的金鑰都不通過
  assert.equal(web.recoverEntryHolder(code, { chainId: 400, contract: CONTRACT, now: validUntil + 1 }).holder, null);
  assert.equal(web.recoverEntryHolder({ ...code, validUntil: now + 13 * 3600 }, { chainId: 400, contract: CONTRACT, now }).holder, null);
  assert.equal(web.recoverEntryHolder({ ...code, entryKey: Wallet.createRandom().address }, { chainId: 400, contract: CONTRACT, now }).holder, null);
  // FT1 仍可解碼
  const ft1 = web.decodeEntryCode(await web.signEntryCode(holder, { ...base, window: 5 }));
  assert.equal(ft1.v, 1);
  assert.equal(web.recoverEntryHolder(ft1, { chainId: 400, contract: CONTRACT, now }).holder, holder.address);
  assert.equal(web.decodeEntryCode("FT2.400.1.2.0x12"), null);
});
