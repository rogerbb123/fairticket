// 身分驗證服務測試：node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const { Wallet, ZeroAddress, verifyMessage, getBytes, keccak256 } = require("ethers");
const { createApp, imageMessage, metaMessage, rpcAllowed } = require("../src/app");
const { mockIdentity } = require("../src/identity");
const { memoryStore } = require("../src/store");
const { passHash, computeNullifier, saltToBytes32, passAuthMessage } = require("../src/signing");
const contractsSigning = require("../../contracts/lib/signing");

const CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const DEPLOYMENT = "synthetic-local";
const organizer = Wallet.createRandom();
const signerKey = Wallet.createRandom().privateKey;
const fan = Wallet.createRandom();
const sameMeIdOther = Wallet.createRandom();
const noMeId = Wallet.createRandom();
const noKyc = Wallet.createRandom();
const wheel = Wallet.createRandom();
const GATES = new Set(); // 測試用：活動 1 的驗票人員

function setup({ now, relayer, sponsor, cfg: extraCfg = {}, chain: extraChain = {} } = {}) {
  const identities = {
    [fan.address.toLowerCase()]: { did: "did:me:alice", hasMeId: true, kyc: true },
    [sameMeIdOther.address.toLowerCase()]: { did: "did:me:alice", hasMeId: true, kyc: true },
    [noMeId.address.toLowerCase()]: { did: null, hasMeId: false, kyc: false },
    [noKyc.address.toLowerCase()]: { did: "did:me:bob", hasMeId: true, kyc: false },
    [wheel.address.toLowerCase()]: { did: "did:me:wheel", hasMeId: true, kyc: true, accessible: true },
  };
  const store = memoryStore({ 1: { title: "迎新晚會", description: "", venue: "", organizer_name: "", poster_url: "" } });
  const logs = [];
  const chain = {
    chainId: async () => 31337,
    latestBlock: async () => ({ number: 10, timestamp: 1000 }),
    getOrganizer: async (id) => (id === 1 || id === 2 ? organizer.address : ZeroAddress),
    isGate: async (id, w) => id === 1 && GATES.has(w.toLowerCase()),
    findRevocation: async (id, tokenId) => (id === 1 && tokenId === 7 ? { wallet: fan.address, reasonCode: 2 } : null),
    rpc: async (body) => ({ jsonrpc: "2.0", id: body.id, result: "0x1" }),
    ...extraChain,
  };
  const cfg = { corsOrigins: ["*"], passSignerKey: signerKey, secretSalt: "test-salt", contractAddress: CONTRACT, deploymentId: DEPLOYMENT, ...extraCfg };
  const app = createApp({ cfg, identity: mockIdentity({ identities, defaultKyc: false }), store, chain, relayer, sponsor, now, chainNow: now ? async () => now() : undefined, log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
  return { app, store, logs };
}

async function withServer(app, fn) {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

const post = (base, path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** 以錢包本人的簽章申請通行證；t 是服務端的「現在」（測試注入的 now） */
async function passAuthOf(w, t = Math.floor(Date.now() / 1000)) {
  const until = t + 1800;
  return { until, sig: await w.signMessage(passAuthMessage(w.address, until, DEPLOYMENT, CONTRACT)) };
}
const passPost = async (base, w, eventId, extra = {}, t) =>
  post(base, "/v1/pass", { address: w.address, eventId, ...extra, auth: await passAuthOf(w, t) });

test("簽章格式與合約端（contracts/lib/signing.js）一致", () => {
  const fields = { wallet: fan.address, nullifier: "0x" + "ab".repeat(32), eventId: 3, expiry: 1234, chainId: 400, contract: CONTRACT };
  assert.equal(passHash(fields), contractsSigning.passHash(fields));
  const salt = saltToBytes32("s");
  assert.equal(computeNullifier(salt, "did:me:x", 3), contractsSigning.computeNullifier(salt, "did:me:x", 3));
});

test("ID-1、ID-3：簽發通行證，內容可由簽章者還原", async () => {
  const { app } = setup({ now: () => 5000 });
  await withServer(app, async (base) => {
    const res = await passPost(base, fan, 1, {}, 5000);
    assert.equal(res.status, 200);
    const { nullifier, expiry, pass } = await res.json();
    assert.equal(expiry, 5600); // ID-4：10 分鐘
    const hash = passHash({ wallet: fan.address, nullifier, eventId: 1, expiry, chainId: 31337, contract: CONTRACT });
    assert.equal(verifyMessage(getBytes(hash), pass), new Wallet(signerKey).address);
  });
});

test("ID-2：同人同場代號相同（換錢包也一樣）、不同場不同", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const a1 = await (await passPost(base, fan, 1)).json();
    const a1b = await (await passPost(base, sameMeIdOther, 1)).json();
    const a2 = await (await passPost(base, fan, 2)).json();
    assert.equal(a1.nullifier, a1b.nullifier);
    assert.notEqual(a1.nullifier, a2.nullifier);
    const otherDid = computeNullifier(saltToBytes32("test-salt"), "did:me:another", 1);
    assert.notEqual(a1.nullifier, otherDid);
  });
});

test("ID-1：未綁定 ME ID、未完成 KYC、活動不存在、格式錯誤時不簽發", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    let r = await passPost(base, noMeId, 1);
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, "NO_ME_ID");
    r = await passPost(base, noKyc, 1);
    assert.equal((await r.json()).error.code, "KYC_INCOMPLETE");
    r = await passPost(base, fan, 99);
    assert.equal(r.status, 404);
    r = await post(base, "/v1/pass", { address: "0x123", eventId: 1 });
    assert.equal(r.status, 400);
  });
});

test("12.3：同一地址 1 分鐘內超過 5 次即限流", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const w = Wallet.createRandom();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await passPost(base, w, 1)).status);
    assert.equal(codes[5], 429);
  });
});

test("申請通行證要錢包本人簽章：別人不能用你的地址申請、也不能把你的限流次數用完", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const attacker = Wallet.createRandom();
    // 沒附簽章、簽章不是本人、期限過長或已過期 → 一律拒絕
    const bad = [
      undefined,
      await passAuthOf(attacker),
      { ...(await passAuthOf(fan)), until: Math.floor(Date.now() / 1000) + 7200 },
      await passAuthOf(fan, Math.floor(Date.now() / 1000) - 3600),
    ];
    for (const auth of bad) {
      const r = await post(base, "/v1/pass", { address: fan.address, eventId: 1, auth });
      assert.equal(r.status, 401);
      assert.equal((await r.json()).error.code, "AUTH_INVALID");
    }
    // 攻擊者狂送 10 次假申請後，本人仍然拿得到通行證
    for (let i = 0; i < 10; i++) await post(base, "/v1/pass", { address: fan.address, eventId: 1, auth: await passAuthOf(attacker) });
    assert.equal((await passPost(base, fan, 1)).status, 200);
  });
});

test("ID-5：日誌與資料庫只見匿名代號前 8 碼，不含 ME ID", async () => {
  const { app, store, logs } = setup();
  await withServer(app, async (base) => {
    const { nullifier } = await (await passPost(base, fan, 1)).json();
    const all = JSON.stringify([logs, store.passRequests]);
    assert.ok(!all.includes("did:me:alice"));
    assert.ok(!all.includes(nullifier));
    assert.ok(all.includes(nullifier.slice(0, 10)));
  });
});

test("RPC 轉發：只允許讀取與已簽好的交易", async () => {
  assert.ok(rpcAllowed("eth_call"));
  assert.ok(rpcAllowed("eth_sendRawTransaction"));
  for (const m of ["eth_sendTransaction", "eth_sign", "evm_increaseTime", "hardhat_setBalance", "personal_sign"]) assert.ok(!rpcAllowed(m), m);
  const { app } = setup();
  await withServer(app, async (base) => {
    const ok = await post(base, "/v1/rpc", { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
    assert.equal((await ok.json()).result, "0x1");
    const blocked = await post(base, "/v1/rpc", { jsonrpc: "2.0", id: 1, method: "evm_increaseTime", params: [100] });
    assert.equal(blocked.status, 403);
  });
});

test("EV-4：只有主辦方簽章才能更新活動資訊，任何人可讀", async () => {
  const now = () => 7000;
  const { app } = setup({ now });
  await withServer(app, async (base) => {
    const meta = { title: "新活動", description: "介紹", venue: "禮堂", organizer_name: "系學會", poster_url: "" };
    const put = async (wallet) => {
      const sig = await wallet.signMessage(metaMessage(2, 7000, meta));
      return fetch(`${base}/v1/events/2`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-ft-address": wallet.address, "x-ft-timestamp": "7000", "x-ft-signature": sig },
        body: JSON.stringify({ meta }),
      });
    };
    assert.equal((await put(fan)).status, 403);
    assert.equal((await put(organizer)).status, 200);
    const got = await (await fetch(`${base}/v1/events/2`)).json();
    assert.equal(got.title, "新活動");
  });
});

test("活動資訊可帶票區名稱與購票須知；格式錯誤一律拒絕", async () => {
  const now = () => 7000;
  const { app } = setup({ now });
  await withServer(app, async (base) => {
    const put = async (meta) => {
      const sig = await organizer.signMessage(metaMessage(2, 7000, meta));
      return fetch(`${base}/v1/events/2`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": "7000", "x-ft-signature": sig },
        body: JSON.stringify({ meta }),
      });
    };
    const ok = { title: "演唱會", zones: [{ name: "搖滾區", color: "#ff3d8b" }, { name: "看台區", color: "", obstructed: true, note: "部分座位被音控台遮擋" }], notice: "每人限購 4 張" };
    assert.equal((await put(ok)).status, 200);
    const got = await (await fetch(`${base}/v1/events/2`)).json();
    assert.deepEqual(got.zones.map((z) => z.name), ["搖滾區", "看台區"]);
    assert.equal(got.notice, "每人限購 4 張");
    assert.deepEqual(got.zones[1], { name: "看台區", color: "", obstructed: true, note: "部分座位被音控台遮擋" });
    assert.equal(got.zones[0].obstructed, undefined);
    assert.equal((await put({ title: "x", zones: [{ name: "A", obstructed: true, note: "x".repeat(81) }] })).status, 400);
    // 網站內建的示範座位圖（/seatmaps/…）可以存；路徑不合規則就拒絕
    assert.equal((await put({ title: "x", seatmap_url: "/seatmaps/gym.svg" })).status, 200);
    assert.equal((await (await fetch(`${base}/v1/events/2`)).json()).seatmap_url, "/seatmaps/gym.svg");
    assert.equal((await put({ title: "x", seatmap_url: "/seatmaps/../x.svg" })).status, 400);
    assert.equal((await put({ title: "x", zones: [{ name: "", color: "#000000" }] })).status, 400);
    assert.equal((await put({ title: "x", zones: [{ name: "A", color: "red" }] })).status, 400);
    assert.equal((await put({ title: "x", zones: Array.from({ length: 254 }, () => ({ name: "A" })) })).status, 200);
    assert.equal((await put({ title: "x", zones: Array.from({ length: 255 }, () => ({ name: "A" })) })).status, 400);
    // 價位與小區：粉絲挑區帶 tier；系統配區帶 areas（小區與張數）
    const tiered = { title: "x", zones: [{ name: "A 區", tier: "搖滾" }, { name: "看台", areas: [{ name: "左區", seats: 60 }, { name: "右區", seats: 40 }] }] };
    assert.equal((await put(tiered)).status, 200);
    const tz = (await (await fetch(`${base}/v1/events/2`)).json()).zones;
    assert.equal(tz[0].tier, "搖滾");
    assert.deepEqual(tz[1].areas, [{ name: "左區", seats: 60 }, { name: "右區", seats: 40 }]);
    assert.equal((await put({ title: "x", zones: [{ name: "看台", areas: [{ name: "左區", seats: 0 }] }] })).status, 400);
    assert.equal((await put({ title: "x", zones: [{ name: "看台", areas: [{ name: "", seats: 5 }] }] })).status, 400);
    assert.equal((await put({ title: "x", zones: [{ name: "看台", areas: Array.from({ length: 301 }, (_, i) => ({ name: `A${i}`, seats: 1 })) }] })).status, 400);
    assert.equal((await put({ title: "x", zones: [{ name: "A", tier: "x".repeat(21) }] })).status, 400);
    // 分類只收固定清單；相簿最多 12 張、網址規則同海報
    const gal = { title: "x", category: "concert", gallery: ["https://example.com/a.jpg", "/seatmaps/gym.svg"] };
    assert.equal((await put(gal)).status, 200);
    const gm = await (await fetch(`${base}/v1/events/2`)).json();
    assert.equal(gm.category, "concert");
    assert.deepEqual(gm.gallery, gal.gallery);
    assert.equal((await put({ title: "x", category: "party" })).status, 400);
    assert.equal((await put({ title: "x", gallery: ["http://example.com/a.jpg"] })).status, 400);
    assert.equal((await put({ title: "x", gallery: Array.from({ length: 13 }, () => "https://example.com/a.jpg") })).status, 400);
  });
});

test("活動圖片：只有主辦方能上傳、只收真的圖片；上傳後的網址可以存進座位圖與分段介紹", async () => {
  const now = () => 7000;
  const { app } = setup({ now });
  // 最小的合法 PNG 檔頭（服務只看檔頭判斷格式）
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
  await withServer(app, async (base) => {
    const upload = async (wallet, buf, type = "image/png") => {
      const sig = await wallet.signMessage(imageMessage(2, 7000, keccak256(buf)));
      return fetch(`${base}/v1/events/2/images`, {
        method: "POST",
        headers: { "content-type": type, "x-ft-address": wallet.address, "x-ft-timestamp": "7000", "x-ft-signature": sig },
        body: buf,
      });
    };
    assert.equal((await upload(fan, png)).status, 403);
    assert.equal((await upload(organizer, Buffer.from("<svg onload=alert(1)>"), "image/png")).status, 400); // 檔頭不是圖片
    assert.equal((await upload(organizer, png, "image/jpeg")).status, 400); // 宣稱的格式與檔頭不符
    const res = await upload(organizer, png);
    assert.equal(res.status, 200);
    const { url } = await res.json();
    assert.match(url, /^\/v1\/images\/[0-9a-f]{24}\.png$/);
    const img = await fetch(base + url);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);

    const put = async (meta) => {
      const sig = await organizer.signMessage(metaMessage(2, 7000, meta));
      return fetch(`${base}/v1/events/2`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": "7000", "x-ft-signature": sig },
        body: JSON.stringify({ meta }),
      });
    };
    const sections = [{ title: "演出陣容", text: "吉他社\n熱舞社", images: [url] }];
    assert.equal((await put({ title: "演唱會", poster_url: url, seatmap_url: url, sections })).status, 200);
    const got = await (await fetch(`${base}/v1/events/2`)).json();
    assert.equal(got.seatmap_url, url);
    assert.deepEqual(got.sections, sections);
    assert.equal((await put({ title: "x", seatmap_url: "http://example.com/a.png" })).status, 400);
    assert.equal((await put({ title: "x", sections: [{ title: "", text: "a", images: [] }] })).status, 400);
    assert.equal((await put({ title: "x", sections: [{ title: "a", text: "", images: Array(5).fill(url) }] })).status, 400);
    assert.equal((await put({ title: "x", sections: [{ title: "a", text: "", images: ["javascript:alert(1)"] }] })).status, 400);
    assert.equal((await put({ title: "x", sections: Array.from({ length: 7 }, () => ({ title: "a", text: "b", images: [] })) })).status, 400);
  });
});

test("CK-5：驗票手機備份待補送清單，只接受該場驗票人員的簽章", async () => {
  const { gateMessage } = require("../src/app");
  const gate = Wallet.createRandom();
  const now = () => 9000;
  const { app, store } = setup({ now });
  GATES.add(gate.address.toLowerCase());
  await withServer(app, async (base) => {
    const send = async (wallet, body = { deviceId: "dev-1", pending: [{ tokenId: 3, scannedAt: 123 }] }) => {
      const sig = await wallet.signMessage(gateMessage(1, 9000));
      return fetch(`${base}/v1/gate/1/session`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ft-address": wallet.address, "x-ft-timestamp": "9000", "x-ft-signature": sig },
        body: JSON.stringify(body),
      });
    };
    assert.equal((await send(fan)).status, 403);
    assert.equal((await send(gate)).status, 200);
    assert.equal(store.gateSessions.size, 1);
    assert.equal((await send(gate, { deviceId: "x", pending: [{ tokenId: "abc" }] })).status, 400);
  });
  GATES.clear();
});

test("申訴：只有被取消票券的持票人能申訴；主辦方看得到內容並回覆；公開只有件數", async () => {
  const { appealMessage, replyMessage, organizerAppealsMessage, myAppealsMessage } = require("../src/app");
  const now = () => 8000;
  const { app } = setup({ now });
  const headers = async (wallet, msg) => ({ "x-ft-address": wallet.address, "x-ft-timestamp": "8000", "x-ft-signature": await wallet.signMessage(msg) });
  await withServer(app, async (base) => {
    const text = "我是本人，沒有轉賣，請重新審查";
    // 不是被取消的持票人 → 拒絕
    let r = await post(base, "/v1/appeals/1/7", { message: text }, await headers(noKyc, appealMessage(1, 7, 8000, text)));
    assert.equal(r.status, 403);
    // 這張票沒有被取消 → 拒絕
    r = await post(base, "/v1/appeals/1/8", { message: text }, await headers(fan, appealMessage(1, 8, 8000, text)));
    assert.equal(r.status, 403);
    // 簽章內容不符 → 拒絕
    r = await post(base, "/v1/appeals/1/7", { message: text }, await headers(fan, appealMessage(1, 7, 8000, "別的內容")));
    assert.equal(r.status, 401);
    r = await post(base, "/v1/appeals/1/7", { message: text }, await headers(fan, appealMessage(1, 7, 8000, text)));
    assert.equal(r.status, 200);
    // 公開統計
    assert.deepEqual(await (await fetch(`${base}/v1/appeals/1/stats`)).json(), { total: 1, replied: 0 });
    // 非主辦方看不到內容
    r = await fetch(`${base}/v1/appeals/1`, { headers: await headers(fan, organizerAppealsMessage(1, 8000)) });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/v1/appeals/1`, { headers: await headers(organizer, organizerAppealsMessage(1, 8000)) });
    const list = (await r.json()).appeals;
    assert.equal(list.length, 1);
    assert.equal(list[0].message, text);
    assert.equal(list[0].reason_code, 2);
    // 主辦方回覆 → 持票人看得到；回覆後不能再改申訴
    const reply = "已重新審查，確認為誤判，已私訊補償方式";
    r = await post(base, "/v1/appeals/1/7/reply", { reply }, await headers(organizer, replyMessage(1, 7, 8000, reply)));
    assert.equal(r.status, 200);
    r = await post(base, "/v1/appeals/mine", {}, await headers(fan, myAppealsMessage(8000)));
    const mine = (await r.json()).appeals;
    assert.equal(mine[0].reply, reply);
    assert.equal(mine[0].status, "replied");
    r = await post(base, "/v1/appeals/1/7", { message: "再補充" }, await headers(fan, appealMessage(1, 7, 8000, "再補充")));
    assert.equal(r.status, 409);
  });
});

test("C-10 無障礙資格通行證：只發給有資格的人，格式與合約端一致", async () => {
  const { accessPassHash } = require("../src/signing");
  const fields = { wallet: fan.address, nullifier: "0x" + "cd".repeat(32), eventId: 4, expiry: 99, chainId: 400, contract: CONTRACT };
  assert.equal(accessPassHash(fields), contractsSigning.accessPassHash(fields));
  assert.notEqual(accessPassHash(fields), passHash(fields)); // 兩種通行證不能互用
  const { app } = setup({ now: () => 1000 });
  await withServer(app, async (base) => {
    const denied = await passPost(base, fan, 1, { access: true }, 1000);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "NOT_ACCESSIBLE");
    const ok = await passPost(base, wheel, 1, { access: true }, 1000);
    assert.equal(ok.status, 200);
    const p = await ok.json();
    const signer = verifyMessage(getBytes(accessPassHash({ wallet: wheel.address, nullifier: p.nullifier, eventId: 1, expiry: p.expiry, chainId: 31337, contract: CONTRACT })), p.pass);
    assert.equal(signer, new Wallet(signerKey).address);
    assert.deepEqual(Object.keys(p).sort(), ["expiry", "nullifier", "pass"]);
  });
});

test("手續費代付：只代送格式正確、簽章有效、期限合理的操作；合約會拒絕的不送", async () => {
  const relaySigning = require("../../contracts/lib/relay");
  const sent = [];
  const relayer = {
    execute: async (action) => {
      if (action.kind === 3) throw Object.assign(new Error("NotHolder"), { code: "RELAY_REJECTED", revert: "NotHolder" });
      sent.push(action);
      return { txHash: "0xabc", block: 11 };
    },
  };
  const { app } = setup({ now: () => 1000, relayer });
  const sign = async (wallet, kind, params) => {
    const action = relaySigning.makeAction(kind, { nonce: 0, deadline: 1000 + 600, ...params });
    const sig = await relaySigning.signAction(wallet, { chainId: 31337, contract: CONTRACT }, action);
    const json = Object.fromEntries(Object.entries(action).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
    return { action: json, sig };
  };
  await withServer(app, async (base) => {
    const cfg = await (await fetch(`${base}/v1/config`)).json();
    assert.equal(cfg.relay, true);
    let r = await post(base, "/v1/relay", await sign(fan, relaySigning.KIND.withdraw, {}));
    assert.equal(r.status, 200);
    assert.equal(sent.length, 1);
    // 合約會拒絕 → 不送、回報原因
    r = await post(base, "/v1/relay", await sign(fan, relaySigning.KIND.release, { a: 5 }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.detail, "NotHolder");
    // 期限超過 1 小時 → 拒絕
    r = await post(base, "/v1/relay", await sign(fan, relaySigning.KIND.withdraw, { deadline: 1000 + 7200 }));
    assert.equal(r.status, 401);
    // 不支援的操作種類 → 拒絕
    r = await post(base, "/v1/relay", await sign(fan, 9, {}));
    assert.equal(r.status, 400);
    assert.equal(sent.length, 1);
  });
  const { app: off } = setup({ now: () => 1000 });
  await withServer(off, async (base) => {
    const r = await post(base, "/v1/relay", await sign(fan, 7, {}));
    assert.equal(r.status, 503);
  });
});

test("C-11：RPC 依來源 IP 限流，批次逐筆計數，超過時整個請求不轉發；0 表示不限", async () => {
  const call = (id) => ({ jsonrpc: "2.0", id, method: "eth_blockNumber", params: [] });
  const from = (ip) => ({ "x-forwarded-for": ip });
  let forwarded = 0;
  const chain = { rpc: async (body) => { forwarded++; return Array.isArray(body) ? body.map((c) => ({ id: c.id, result: "0x1" })) : { id: body.id, result: "0x1" }; } };
  const { app } = setup({ cfg: { rpcRatePerMin: 5, trustProxy: true }, chain });
  await withServer(app, async (base) => {
    for (let i = 0; i < 3; i++) assert.equal((await post(base, "/v1/rpc", call(i), from("10.0.0.1"))).status, 200);
    const r = await post(base, "/v1/rpc", [call(1), call(2), call(3)], from("10.0.0.1"));
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.code, "RATE_LIMITED");
    assert.equal(forwarded, 3); // 第二個請求一筆都沒轉發
    // 被拒絕的請求不佔額度：還剩 2 筆
    assert.equal((await post(base, "/v1/rpc", [call(1), call(2)], from("10.0.0.1"))).status, 200);
    assert.equal((await post(base, "/v1/rpc", call(9), from("10.0.0.1"))).status, 429);
    // 不同 IP 互不影響
    assert.equal((await post(base, "/v1/rpc", [call(1), call(2), call(3)], from("10.0.0.2"))).status, 200);
  });
  const { app: unlimited } = setup({ cfg: { rpcRatePerMin: 0 } });
  await withServer(unlimited, async (base) => {
    for (let i = 0; i < 8; i++) assert.equal((await post(base, "/v1/rpc", call(i))).status, 200);
  });
});

test("C-11：限流視窗 60 秒後重新計數", async () => {
  let t = 1000;
  const { app } = setup({ now: () => t, cfg: { rpcRatePerMin: 1 } });
  const call = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };
  await withServer(app, async (base) => {
    assert.equal((await post(base, "/v1/rpc", call)).status, 200);
    assert.equal((await post(base, "/v1/rpc", call)).status, 429);
    t += 60;
    assert.equal((await post(base, "/v1/rpc", call)).status, 200);
  });
});

test("C-12：同一張票先後被取消兩次（不同錢包）→ 各自申訴、互相看不到；主辦方指定錢包回覆", async () => {
  const { appealMessage, replyMessage, myAppealsMessage } = require("../src/app");
  // 票 7 先後在 fan、wheel 手上被取消
  const revoked = { [fan.address.toLowerCase()]: 2, [wheel.address.toLowerCase()]: 3 };
  const chain = { findRevocation: async (id, tokenId, wallet) => (id === 1 && tokenId === 7 && revoked[wallet.toLowerCase()] ? { wallet, reasonCode: revoked[wallet.toLowerCase()] } : null) };
  const { app } = setup({ now: () => 8000, chain });
  const headers = async (wallet, msg) => ({ "x-ft-address": wallet.address, "x-ft-timestamp": "8000", "x-ft-signature": await wallet.signMessage(msg) });
  const mine = async (base, w) => (await (await post(base, "/v1/appeals/mine", {}, await headers(w, myAppealsMessage(8000)))).json()).appeals;
  await withServer(app, async (base) => {
    for (const w of [fan, wheel]) {
      const text = `申訴 ${w.address}`;
      assert.equal((await post(base, "/v1/appeals/1/7", { message: text }, await headers(w, appealMessage(1, 7, 8000, text)))).status, 200);
    }
    // 沒被取消過的人不能申訴
    assert.equal((await post(base, "/v1/appeals/1/7", { message: "我也要" }, await headers(noKyc, appealMessage(1, 7, 8000, "我也要")))).status, 403);
    assert.deepEqual((await mine(base, fan)).map((a) => [a.wallet, a.reason_code]), [[fan.address.toLowerCase(), 2]]);
    assert.deepEqual((await mine(base, wheel)).map((a) => [a.wallet, a.reason_code]), [[wheel.address.toLowerCase(), 3]]);
    // 兩筆申訴、沒指定錢包 → 400；錢包格式錯 → 400
    const sig = await headers(organizer, replyMessage(1, 7, 8000, "已處理"));
    assert.equal((await post(base, "/v1/appeals/1/7/reply", { reply: "已處理" }, sig)).status, 400);
    assert.equal((await post(base, "/v1/appeals/1/7/reply", { reply: "已處理", wallet: "0x1234" }, sig)).status, 400);
    // 指定錢包各回覆一次
    assert.equal((await post(base, "/v1/appeals/1/7/reply", { reply: "已處理", wallet: fan.address }, sig)).status, 200);
    assert.equal((await mine(base, fan))[0].status, "replied");
    assert.equal((await mine(base, wheel))[0].status, "open");
    assert.equal((await post(base, "/v1/appeals/1/7/reply", { reply: "已處理", wallet: wheel.address }, sig)).status, 200);
    assert.equal((await mine(base, wheel))[0].reply, "已處理");
    // 沒有申訴的錢包 → 404
    assert.equal((await post(base, "/v1/appeals/1/7/reply", { reply: "已處理", wallet: noKyc.address }, sig)).status, 404);
  });
});

test("C-13：平台錢包低於保留額度 → 停代付與水龍頭，health／config 反映；足夠時照常", async () => {
  const { parseEther } = require("ethers");
  const relaySigning = require("../../contracts/lib/relay");
  const platform = Wallet.createRandom();
  let balance = parseEther("0.5");
  let asked = 0;
  let t = 1000;
  const sponsor = { getAddress: async () => platform.address };
  const chain = { provider: { getBalance: async (a) => (a === platform.address ? (asked++, balance) : parseEther("1")) } };
  const relayer = { execute: async () => ({ txHash: "0xabc", block: 11 }) };
  const { app } = setup({ now: () => t, relayer, sponsor, chain, cfg: { platformReserveMec: "1", faucetMec: "0.1" } });
  const relayBody = async (nonce) => {
    const action = relaySigning.makeAction(relaySigning.KIND.withdraw, { nonce, deadline: t + 600 });
    const sig = await relaySigning.signAction(fan, { chainId: 31337, contract: CONTRACT }, action);
    return { action: Object.fromEntries(Object.entries(action).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])), sig };
  };
  await withServer(app, async (base) => {
    let r = await post(base, "/v1/relay", await relayBody(0));
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, "RELAY_DISABLED");
    assert.equal((await post(base, "/v1/demo/faucet", { address: fan.address })).status, 403);
    assert.equal((await (await fetch(`${base}/v1/health`)).json()).platformLow, true);
    assert.equal((await (await fetch(`${base}/v1/config`)).json()).relay, false);
    assert.equal(asked, 1); // 餘額查詢快取 30 秒
    // 補錢之後，快取過期才會恢復
    balance = parseEther("2");
    assert.equal((await post(base, "/v1/relay", await relayBody(0))).status, 503);
    t += 30;
    assert.equal((await post(base, "/v1/relay", await relayBody(0))).status, 200);
    assert.equal((await (await fetch(`${base}/v1/health`)).json()).platformLow, false);
    assert.equal((await (await fetch(`${base}/v1/config`)).json()).relay, true);
    assert.equal((await (await post(base, "/v1/demo/faucet", { address: fan.address })).json()).skipped, true);
  });
  // 沒有平台錢包：health 沒有 platformLow 這個鍵；保留額度 0 = 不啟用，不查餘額
  const { app: none } = setup();
  await withServer(none, async (base) => {
    assert.equal(Object.hasOwn(await (await fetch(`${base}/v1/health`)).json(), "platformLow"), false);
  });
  asked = 0;
  balance = 0n;
  const { app: off } = setup({ now: () => 1000, relayer, sponsor, chain });
  await withServer(off, async (base) => {
    assert.equal((await post(base, "/v1/relay", await relayBody(0))).status, 200);
    assert.equal((await (await fetch(`${base}/v1/health`)).json()).platformLow, false);
    assert.equal(asked, 0);
  });
});

test("C-15：/v1/config 附部署代號與模組地址；部署紀錄沒有時為 null", async () => {
  const modules = { sales: "0x" + "11".repeat(20), relay: "0x" + "22".repeat(20) };
  const { app } = setup({ cfg: { deploymentId: "localhost:abc", modules } });
  await withServer(app, async (base) => {
    const c = await (await fetch(`${base}/v1/config`)).json();
    assert.equal(c.deploymentId, "localhost:abc");
    assert.deepEqual(c.modules, modules);
  });
  const { app: old } = setup({ cfg: { deploymentId: undefined } });
  await withServer(old, async (base) => {
    const c = await (await fetch(`${base}/v1/config`)).json();
    assert.equal(c.deploymentId, null);
    assert.deepEqual(c.modules, { sales: null, relay: null });
  });
});

test("資料庫暫時失敗：回 502「網路忙碌」，服務不會因未處理的錯誤結束；壞掉的 JSON 回 400", async () => {
  const { app, store } = setup();
  store.listAppeals = async () => { throw new Error("資料庫連線中斷"); };
  store.getEventMeta = async () => { throw new Error("資料庫連線中斷"); };
  await withServer(app, async (base) => {
    let r = await fetch(`${base}/v1/appeals/1/stats`);
    assert.equal(r.status, 502);
    r = await fetch(`${base}/v1/events/1`);
    assert.equal(r.status, 502);
    r = await fetch(base + "/v1/pass", { method: "POST", headers: { "content-type": "application/json" }, body: "{壞掉" });
    assert.equal(r.status, 400);
    // 服務仍然活著
    r = await fetch(`${base}/v1/config`);
    assert.equal(r.status, 200);
  });
});

test("黃牛攻擊實驗室：小號綁到同一個 ME ID 後，通行證的匿名代號和主帳號相同；兩邊都要簽章、只在體驗模式開放", async () => {
  const { linkMessage } = require("../src/app");
  const t = Math.floor(Date.now() / 1000);
  const linkHeaders = async (main, alt, ts = t) => ({
    "x-ft-address": main.address, "x-ft-timestamp": String(ts), "x-ft-signature": await main.signMessage(linkMessage(alt.address, ts)),
  });
  // 關閉時（真實模式、或沒有開 demoTools）一律拒絕
  const { app: off } = setup();
  await withServer(off, async (base) => {
    const alt = Wallet.createRandom();
    const r = await post(base, "/v1/demo/link", { alt: alt.address, altSig: await alt.signMessage(linkMessage(alt.address, t)) }, await linkHeaders(fan, alt));
    assert.equal(r.status, 403);
    assert.equal((await (await fetch(`${base}/v1/config`)).json()).demoLink, false);
  });
  const { app } = setup({ cfg: { demoTools: true } });
  await withServer(app, async (base) => {
    assert.equal((await (await fetch(`${base}/v1/config`)).json()).demoLink, true);
    const alt = Wallet.createRandom();
    // 綁定前：小號沒有 ME ID（測試的模擬身分 defaultKyc=false）
    assert.equal((await passPost(base, alt, 1)).status, 403);
    // 小號沒簽、或簽的是別的錢包 → 拒絕
    assert.equal((await post(base, "/v1/demo/link", { alt: alt.address, altSig: "0x" }, await linkHeaders(fan, alt))).status, 401);
    const other = Wallet.createRandom();
    assert.equal((await post(base, "/v1/demo/link", { alt: alt.address, altSig: await other.signMessage(linkMessage(alt.address, t)) }, await linkHeaders(fan, alt))).status, 401);
    // 兩邊都簽 → 綁定成功，小號拿到和主帳號相同的匿名代號（合約會依代號擋下超買）
    const ok = await post(base, "/v1/demo/link", { alt: alt.address, altSig: await alt.signMessage(linkMessage(alt.address, t)) }, await linkHeaders(fan, alt));
    assert.equal(ok.status, 200);
    const mine = await (await passPost(base, fan, 1)).json();
    const theirs = await (await passPost(base, alt, 1)).json();
    assert.equal(theirs.nullifier, mine.nullifier);
  });
});
