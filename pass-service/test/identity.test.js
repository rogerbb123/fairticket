// ME Hub 身分查詢與 RPC 轉發測試（不連真的測試網，用假的 fetch）
const test = require("node:test");
const assert = require("node:assert/strict");
const { hexToMe, meToHex } = require("../src/bech32");
const { meHubIdentity, meetsKycLevel } = require("../src/identity");
const { createChain, retryable, findRevocation } = require("../src/chain");

// 2026-11 在 ME 測試網實際查到的子帳戶（公開鏈上資料）
const REAL_ME = "me1ya7xmdc765w9nwaqw3fvmr2tn73xh2d5f3vyrc";
const REAL_HEX = "0x277c6db71ed51c59bba07452cd8d4b9fa26ba9b4";

test("bech32：0x 與 me1 位址互轉，和測試網資料一致", () => {
  assert.equal(hexToMe(REAL_HEX), REAL_ME);
  assert.equal(meToHex(REAL_ME), REAL_HEX);
  assert.throws(() => meToHex(REAL_ME.slice(0, -1) + "q"), /檢查碼/);
  assert.throws(() => hexToMe("0x1234"), /不是 0x 位址/);
});

test("KYC 等級比較：未知等級一律不通過", () => {
  assert.ok(meetsKycLevel("KYC_LEVEL_TWO", "KYC_LEVEL_TWO"));
  assert.ok(meetsKycLevel("KYC_LEVEL_THREE", "KYC_LEVEL_TWO"));
  assert.ok(!meetsKycLevel("KYC_LEVEL_ONE", "KYC_LEVEL_TWO"));
  assert.ok(!meetsKycLevel("KYC_LEVEL_SOMETHING", "KYC_LEVEL_ONE"));
  assert.ok(!meetsKycLevel(undefined, "KYC_LEVEL_ONE"));
});

function fakeHub(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams;
    const key = q.has("sub_account") ? q.get("sub_account") : `main:${q.get("address")}`;
    const r = routes[key] ?? routes["*"];
    if (r instanceof Error) throw r;
    const [status, body] = r;
    return { ok: status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
  return { fetchImpl, calls };
}

const info = (kycLevel, status = "DID_STATUS_ACTIVE") => [200, { info: { did: "1788228745701", address: "me1main", status, regionId: "chn", kycLevel, sub_account: REAL_ME } }];
const notFound = [500, { code: 13, message: "failed to get DID by sub-account", details: [] }];

test("ME Hub：用 me1 格式查詢；二級通過、一級擋下、停用擋下", async () => {
  for (const [route, kyc] of [[info("KYC_LEVEL_TWO"), true], [info("KYC_LEVEL_ONE"), false], [info("KYC_LEVEL_TWO", "DID_STATUS_INACTIVE"), false]]) {
    const { fetchImpl, calls } = fakeHub({ [REAL_ME]: route });
    const id = await meHubIdentity({ restUrl: "http://hub", fetchImpl }).lookup("0x277C6DB71ED51C59BBA07452cD8D4b9FA26bA9b4");
    assert.match(calls[0], /QuerySubAccountDidResponse\?sub_account=me1ya7x/);
    assert.equal(id.hasMeId, true);
    assert.equal(id.kycVerified, kyc);
    assert.equal(id.did, "did:me:1788228745701");
  }
});

test("ME Hub：子帳戶查不到時改查主帳戶（ME Pass 的 ME ID 直接綁在 EVM 位址上）", async () => {
  const mainNotFound = [500, { code: 2, message: "codespace did code 111: DID not found", details: [] }];
  const main = [200, { info: { did: "2611095542293", address: REAL_ME, status: "DID_STATUS_ACTIVE", regionId: "me_earth", kycLevel: "KYC_LEVEL_TWO", sub_account: "" } }];
  let hub = fakeHub({ [REAL_ME]: notFound, [`main:${REAL_ME}`]: main });
  let id = await meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl }).lookup(REAL_HEX);
  assert.equal(hub.calls.length, 2);
  assert.match(hub.calls[1], /\/metaearth\/did\/did\?address=me1ya7x/);
  assert.deepEqual([id.hasMeId, id.kycVerified, id.did], [true, true, "did:me:2611095542293"]);

  hub = fakeHub({ [REAL_ME]: notFound, [`main:${REAL_ME}`]: mainNotFound });
  id = await meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl }).lookup(REAL_HEX);
  assert.deepEqual([id.hasMeId, id.kycVerified], [false, false]);
});

test("ME Hub：查無此人 → 沒有 ME ID；連不上或 502 → 服務暫停，不當成沒有 ME ID", async () => {
  let hub = fakeHub({ "*": notFound });
  let id = await meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl }).lookup(REAL_HEX);
  assert.deepEqual([id.hasMeId, id.kycVerified], [false, false]);

  hub = fakeHub({ "*": new Error("ECONNREFUSED") });
  await assert.rejects(meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl }).lookup(REAL_HEX), (e) => e.code === "CHAIN_UNAVAILABLE");
  assert.equal(hub.calls.length, 2); // 重試一次

  hub = fakeHub({ "*": [502, "Bad Gateway"] });
  await assert.rejects(meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl }).lookup(REAL_HEX), (e) => e.code === "CHAIN_UNAVAILABLE");

  assert.throws(() => meHubIdentity({ restUrl: "http://hub", minLevel: "TWO" }), /不是有效等級/);
});

test("RPC 轉發：送交易不重試、讀取逾時會中止", async () => {
  assert.equal(retryable({ method: "eth_call" }), true);
  assert.equal(retryable([{ method: "eth_call" }, { method: "eth_sendRawTransaction" }]), false);
  const slow = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const chain = createChain({ rpcUrl: "http://x", contractAddress: null, abi: [], timeoutMs: 50, fetchImpl: slow });
  const t = Date.now();
  // AbortSignal.timeout 的計時器不會撐住事件迴圈（Node 22 會直接結束並把這個測試標成取消），用一個一般計時器撐住
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    await assert.rejects(chain.rpc({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }), /aborted/);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - t < 1000);
});

test("C-14：通過認證的結果快取；未通過、沒有 ME ID、查詢失敗都不快取；過期重查；0 關閉", async () => {
  let t = 1000;
  const now = () => t;
  let hub = fakeHub({ [REAL_ME]: info("KYC_LEVEL_TWO") });
  let idn = meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl, now });
  const first = await idn.lookup(REAL_HEX);
  first.kycVerified = false; // 呼叫端改動回傳值不能影響快取
  assert.equal((await idn.lookup(REAL_HEX)).kycVerified, true);
  assert.equal(hub.calls.length, 1);
  t += 59;
  await idn.lookup(REAL_HEX);
  assert.equal(hub.calls.length, 1);
  t += 1; // 滿 60 秒重查
  await idn.lookup(REAL_HEX);
  assert.equal(hub.calls.length, 2);

  for (const route of [info("KYC_LEVEL_ONE"), notFound]) {
    hub = fakeHub({ "*": route });
    idn = meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl, now });
    await idn.lookup(REAL_HEX);
    const n = hub.calls.length;
    await idn.lookup(REAL_HEX);
    assert.equal(hub.calls.length, n * 2); // 第二次仍然重查
  }

  hub = fakeHub({ "*": new Error("ECONNREFUSED") });
  idn = meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl, now });
  await assert.rejects(idn.lookup(REAL_HEX));
  await assert.rejects(idn.lookup(REAL_HEX));

  hub = fakeHub({ [REAL_ME]: info("KYC_LEVEL_TWO") });
  idn = meHubIdentity({ restUrl: "http://hub", fetchImpl: hub.fetchImpl, now, cacheSec: 0 });
  await idn.lookup(REAL_HEX);
  await idn.lookup(REAL_HEX);
  assert.equal(hub.calls.length, 2);
});

test("C-12：findRevocation 掃完所有區段，回傳本人最後一次被取消的紀錄", async () => {
  const A = "0x" + "aa".repeat(20);
  const B = "0x" + "bb".repeat(20);
  const log = (blockNumber, index, wallet, reasonCode) => ({ blockNumber, index, args: { wallet, reasonCode: BigInt(reasonCode) } });
  // 票先在 A 手上被取消（原因 1），後來在 B 手上（原因 2），再回到 A 手上又被取消（原因 3）
  const logs = [log(10, 0, A, 1), log(9500, 2, B, 2), log(20000, 1, A.toUpperCase().replace("0X", "0x"), 3)];
  const ranges = [];
  const contract = {
    filters: { TicketRevoked: (eventId, tokenId) => ({ eventId, tokenId }) },
    queryFilter: async (_f, from, to) => { ranges.push([from, to]); return logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to); },
  };
  const ctx = { provider: { getBlockNumber: async () => 20500 }, contract, deployBlock: 5 };
  assert.equal((await findRevocation(ctx, 1, 7, A)).reasonCode, 3);
  assert.deepEqual(ranges, [[5, 9004], [9005, 18004], [18005, 20500]]);
  assert.equal((await findRevocation(ctx, 1, 7, B)).reasonCode, 2);
  assert.equal(await findRevocation(ctx, 1, 7, "0x" + "cc".repeat(20)), null);
});
