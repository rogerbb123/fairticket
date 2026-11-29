// 本機端對端測試（規格書 17.3 的本機版）：需先執行 npm run dev（或分別啟動鏈、身分驗證服務、AI 服務）。
// 走過網頁會用到的同一組服務：身分驗證服務 HTTP API、RPC 轉發、合約、AI 服務。
// ⚠ 會改變 demo 狀態（活動 #2 被開獎、活動 #3 有票被核銷）。重跑 npm run dev 即可重置。
const fs = require("fs");
const path = require("path");
const { Contract, FetchRequest, HDNodeWallet, JsonRpcProvider, Network, getBytes, solidityPackedKeccak256 } = require("ethers");
const { computeRandomness, shuffle, allocate } = require("../contracts/lib/lottery");
const relaySigning = require("../contracts/lib/relay");
const { signEntryKeyAuth, signCheckIn, windowOf } = require("../contracts/lib/signing");
const { passAuthMessage } = require("../pass-service/src/signing");

const ROOT = path.join(__dirname, "..");
const PASS = process.env.PASS_URL || "http://localhost:8787";
const AI = process.env.AI_URL || "http://localhost:8100";
const MNEMONIC = "test test test test test test test test test test test junk";
const results = [];

async function check(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ ok: true, name, ms: Date.now() - t0, note });
    console.log(`✓ ${name}${note ? `（${note}）` : ""}`);
  } catch (e) {
    results.push({ ok: false, name, error: e.message });
    console.log(`✗ ${name}：${e.message}`);
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

async function http(base, p, opts = {}) {
  const res = await fetch(base + p, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function main() {
  const { body: cfg } = await http(PASS, "/v1/config");
  assert(cfg.chainId === 31337, "e2e 只能在本機鏈執行");
  const provider = new JsonRpcProvider(new FetchRequest(`${PASS}/v1/rpc`), Network.from(cfg.chainId), { staticNetwork: true, cacheTimeout: -1 });
  const ft = new Contract(cfg.contract, cfg.abi, provider);
  const acct = (i) => HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
  const [organizer, gate, fanA, fanB, fanC, fanD, noMeId, noKyc, extra1] = [1, 2, 3, 4, 5, 6, 8, 9, 15].map(acct);
  const [fanE, wheel] = [7, 18].map(acct);
  const multi = [10, 11, 12, 13, 14].map(acct);
  // 申請通行證要附錢包本人的簽章（passAuthMessage）
  const passBody = async (w, eventId, extra = {}) => {
    const until = Math.floor(Date.now() / 1000) + 1800;
    return JSON.stringify({ address: w.address, eventId, ...extra, auth: { until, sig: await w.signMessage(passAuthMessage(w.address, until, cfg.deploymentId, cfg.contract)) } });
  };
  const pass = async (w, eventId) => {
    const r = await http(PASS, "/v1/pass", { method: "POST", body: await passBody(w, eventId) });
    if (r.status !== 200) throw Object.assign(new Error(r.body.error?.code), { code: r.body.error?.code });
    return r.body;
  };
  const register = async (w, eventId, fn = "register") => {
    const [zone] = await ft.getZones(eventId);
    const p = await pass(w, eventId);
    const c = ft.connect(w);
    const tx = fn === "joinQueue"
      ? await c.joinQueue(eventId, 0, p.nullifier, p.expiry, p.pass, { value: zone.price })
      : await c.register(eventId, p.nullifier, p.expiry, p.pass, { value: zone.price });
    return tx.wait();
  };
  /** 分批搶購下單 */
  const order = async (w, eventId, zone, qty) => {
    const zones = await ft.getZones(eventId);
    const p = await pass(w, eventId);
    return (await ft.connect(w).order(eventId, zone, qty, p.nullifier, p.expiry, p.pass, { value: zones[zone].price * BigInt(qty) })).wait();
  };
  const revertName = (e) => { try { return ft.interface.parseError(e.data || e.info?.error?.data)?.name; } catch { return e.revert?.name; } };
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;

  await check("服務健康檢查", async () => {
    // npm run dev 印出「已啟動」時 AI 服務可能還在載入，最多等 30 秒
    let h, a;
    for (let i = 0; ; i++) {
      try { h = await http(PASS, "/v1/health"); a = await http(AI, "/v1/health"); break; }
      catch (e) { if (i >= 30) throw e; await new Promise((r) => setTimeout(r, 1000)); }
    }
    assert(h.body.ok && a.body.ok, "服務未啟動");
    return `身分模式 ${h.body.identityMode}、儲存 ${h.body.store}、中文說明 ${a.body.llmBackend || (a.body.llm ? "api" : "template")}`;
  });

  await check("ID-1：未綁定 ME ID、未完成 KYC 不簽發通行證", async () => {
    await pass(noMeId, 2).then(() => { throw new Error("應失敗"); }, (e) => assert(e.code === "NO_ME_ID", e.code));
    await pass(noKyc, 2).then(() => { throw new Error("應失敗"); }, (e) => assert(e.code === "KYC_INCOMPLETE", e.code));
  });

  await check("LT-1：粉絲經由通行證登記活動 #2", async () => {
    await register(fanA, 2);
    return `登記人數 ${await ft.queueLength(2, 0)}`;
  });

  await check("R-01：同一個 ME ID 換 5 個錢包登記，只有第一次成功", async () => {
    let ok = 0, blocked = 0;
    for (const w of multi) {
      try { await register(w, 2); ok++; } catch (e) { if (revertName(e) === "AlreadyJoined") blocked++; else throw e; }
    }
    assert(ok === 1 && blocked === 4, `成功 ${ok}、擋下 ${blocked}`);
    return "1 成功、4 次 AlreadyJoined";
  });

  await check("LT-3～LT-5：快轉到截止 → 結束登記 → 上傳種子 → 分批排序", async () => {
    const [info] = await ft.getEventInfo(2);
    const now = await chainNow();
    await http(PASS, "/v1/dev/time-travel", { method: "POST", body: JSON.stringify({ seconds: Number(info.regEnd) - now + 5 }) });
    await (await ft.connect(fanB).closeRegistration(2)).wait();
    await http(PASS, "/v1/dev/mine", { method: "POST", body: JSON.stringify({ blocks: 6 }) });
    const { seed } = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "seed-event-2.localhost.json"), "utf8"));
    await (await ft.connect(organizer).revealSeed(2, seed)).wait();
    while (Number(await ft.statusOf(2)) === 3) await (await ft.connect(fanB).draw(2, 50)).wait();
    assert(Number(await ft.statusOf(2)) === 4, "未進入 Drawn");
  });

  await check("LT-8：公開資料重算抽選，與鏈上一致", async () => {
    const [info] = await ft.getEventInfo(2);
    const [rev] = await ft.queryFilter(ft.filters.SeedRevealed(2), 0);
    const blk = await provider.getBlock(Number(info.drawBlock));
    const regs = await ft.queryFilter(ft.filters.Registered(2), 0);
    const original = regs.sort((a, b) => Number(a.args.position) - Number(b.args.position)).map((l) => l.args.wallet);
    const R = computeRandomness(rev.args.seed, blk.hash);
    const onchain = (await ft.getQueue(2, 0, 0, 100)).map((e) => e.wallet);
    assert(R === info.randomness && shuffle(original, R).every((w, i) => w === onchain[i]), "不一致");
    return `${original.length} 人`;
  });

  // 活動 #3：fanA 已持票
  const tickets = await ft.getTickets(0, 10000);
  const tA = tickets.find((t) => Number(t.eventId) === 3 && t.owner === fanA.address);
  const tB = tickets.find((t) => Number(t.eventId) === 3 && t.owner === fanB.address);
  const entry = (w, tokenId, window) => w.signMessage(getBytes(solidityPackedKeccak256(
    ["string", "uint256", "uint256", "uint256", "address"], ["FT_CHECKIN", tokenId, window, cfg.chainId, cfg.contract])));

  await check("CK-1～CK-3：動態入場碼本機驗簽並核銷，2 秒內", async () => {
    const t0 = Date.now();
    const window = Math.floor((await chainNow()) / 30);
    const sig = await entry(fanA, tA.tokenId, window);
    const { verifyMessage } = require("ethers");
    const signer = verifyMessage(getBytes(solidityPackedKeccak256(["string", "uint256", "uint256", "uint256", "address"], ["FT_CHECKIN", tA.tokenId, window, cfg.chainId, cfg.contract])), sig);
    const [t, owner] = await Promise.all([ft.tickets(tA.tokenId), ft.ownerOf(tA.tokenId)]);
    assert(signer === owner && !t.used, "本機驗證失敗");
    const decided = Date.now() - t0;
    await (await ft.connect(gate).checkIn(tA.tokenId, window, sig)).wait();
    assert(decided < 2000, `${decided}ms`);
    return `判斷 ${decided}ms`;
  });

  await check("R-09：同一張票第二次掃描 → TicketUsed", async () => {
    const window = Math.floor((await chainNow()) / 30);
    const sig = await entry(fanA, tA.tokenId, window);
    try { await ft.connect(gate).checkIn.staticCall(tA.tokenId, window, sig); throw new Error("應失敗"); }
    catch (e) { assert(revertName(e) === "TicketUsed", revertName(e)); }
  });

  await check("R-07：90 秒前的入場碼截圖 → BadCheckIn", async () => {
    const window = Math.floor(((await chainNow()) - 90) / 30);
    const sig = await entry(fanB, tB.tokenId, window);
    try { await ft.connect(gate).checkIn.staticCall(tB.tokenId, window, sig); throw new Error("應失敗"); }
    catch (e) { assert(revertName(e) === "BadCheckIn", revertName(e)); }
  });

  await check("TR-3、TR-4、TR-2：釋出到候補池 → 新粉絲加入候補立即以原價配對", async () => {
    await (await ft.connect(fanB).releaseToPool(tB.tokenId)).wait();
    await register(extra1, 3, "joinQueue");
    assert((await ft.ownerOf(tB.tokenId)) === extra1.address, "未配對");
    const credit = await ft.credits(fanB.address);
    return `賣家待提領 ${Number(credit) / 1e18} MEC（已扣 5% 抽成）`;
  });

  const tC = tickets.find((t) => Number(t.eventId) === 3 && t.owner === fanC.address);
  const tD = tickets.find((t) => Number(t.eventId) === 3 && t.owner === fanD.address);
  const base = (tokenId) => ({ tokenId, chainId: cfg.chainId, contract: cfg.contract });

  await check("CK-1 改良：持票人授權一次手機入場金鑰（FT2），金鑰簽的入場碼可核銷", async () => {
    const { Wallet } = require("ethers");
    const key = Wallet.createRandom();
    const now = await chainNow();
    const validUntil = now + 600; // 入場金鑰授權最長 15 分鐘
    const auth = await signEntryKeyAuth(fanC, { ...base(tC.tokenId), entryKey: key.address, validUntil });
    // 模擬 5 分鐘後再出示：錢包不必再簽，只由金鑰簽（授權最長 15 分鐘）
    await http(PASS, "/v1/dev/time-travel", { method: "POST", body: JSON.stringify({ seconds: 300 }) });
    const window = windowOf(await chainNow());
    const sig = await signCheckIn(key, { ...base(tC.tokenId), window });
    await (await ft.connect(gate).checkInDelegated(tC.tokenId, window, key.address, validUntil, auth, sig)).wait();
    assert((await ft.tickets(tC.tokenId)).used, "未核銷");
    return "授權 1 次、5 分鐘後由金鑰簽章入場";
  });

  await check("CK-5：驗票手機離線放行，1 小時後恢復連線補送上鏈", async () => {
    const window = windowOf(await chainNow());
    const sig = await signCheckIn(fanD, { ...base(tD.tokenId), window });
    await http(PASS, "/v1/dev/time-travel", { method: "POST", body: JSON.stringify({ seconds: 3600 }) });
    try { await ft.connect(gate).checkIn.staticCall(tD.tokenId, window, sig); throw new Error("一般核銷應已過期"); }
    catch (e) { assert(revertName(e) === "BadCheckIn", revertName(e)); }
    await (await ft.connect(gate).checkInLate(tD.tokenId, window, sig)).wait();
    assert((await ft.tickets(tD.tokenId)).used, "補送未核銷");
    // 驗票手機備份待補送清單（只有票號與時間）
    const ts = Math.floor(Date.now() / 1000);
    const gsig = await gate.signMessage(`FairTicket 驗票同步\n活動:3\n時間:${ts}`);
    const r = await http(PASS, "/v1/gate/3/session", { method: "POST", headers: { "x-ft-address": gate.address, "x-ft-timestamp": String(ts), "x-ft-signature": gsig },
      body: JSON.stringify({ deviceId: "e2e-device", pending: [{ tokenId: Number(tD.tokenId), scannedAt: Date.now() }] }) });
    assert(r.status === 200, JSON.stringify(r.body));
    const fsig = await fanA.signMessage(`FairTicket 驗票同步\n活動:3\n時間:${ts}`);
    const denied = await http(PASS, "/v1/gate/3/session", { method: "POST", headers: { "x-ft-address": fanA.address, "x-ft-timestamp": String(ts), "x-ft-signature": fsig },
      body: JSON.stringify({ deviceId: "x", pending: [] }) });
    assert(denied.status === 403, "非驗票人員應被拒");
    return "一般核銷已過期 → checkInLate 補送成功；待補送清單已備份";
  });

  // ── 分批搶購（活動 #4：販售中，搖滾區已售完） ──
  await check("分批搶購：下單後由身分驗證服務自動結算，電腦配位", async () => {
    await order(fanC, 4, 2, 2);
    const deadline = Date.now() + 30000;
    for (;;) {
      const mine = await ft.ordersOf(4, fanC.address);
      if (mine.every((o) => Number(o.state) !== 0)) {
        assert(mine.some((o) => Number(o.state) === 1), "訂單沒有成交");
        break;
      }
      assert(Date.now() < deadline, "30 秒內沒有自動結算（身分驗證服務的 keeper 是否啟用？）");
      await new Promise((r) => setTimeout(r, 1500));
    }
    const seats = (await ft.getTickets(0, 10000)).filter((t) => Number(t.eventId) === 4 && t.owner === fanC.address).map((t) => Number(t.seat));
    assert(seats.length === 2 && seats.every((s) => s > 0), "沒有座號");
    return `看台區座號 ${seats.join("、")}`;
  });

  await check("R-11：同一個 ME ID 換錢包搶購，限購照樣生效", async () => {
    await order(multi[0], 4, 2, 4); // 上限 4 張
    let blocked = 0;
    for (const w of multi.slice(1)) {
      try { await order(w, 4, 2, 1); } catch (e) { if (revertName(e) === "LimitReached") blocked++; else throw e; }
    }
    assert(blocked === 4, `擋下 ${blocked}`);
    return "第一個錢包買滿 4 張，其餘 4 個錢包 LimitReached";
  });

  await check("搶購售完的票區：不能下單（SoldOut），可以加入原價候補", async () => {
    try { await order(fanD, 4, 0, 1); throw new Error("應失敗"); } catch (e) { assert(revertName(e) === "SoldOut", revertName(e) || e.message); }
    const [zone] = await ft.getZones(4);
    const p = await pass(fanD, 4);
    await (await ft.connect(fanD).joinQueue(4, 0, p.nullifier, p.expiry, p.pass, { value: zone.price })).wait();
    return `搖滾區候補 ${await ft.queueLength(4, 0)} 人`;
  });

  // ── 2026-11-10：代付、無障礙席、退票期、申訴、多票區抽選 ──
  /** 簽好代付操作並送到身分驗證服務 */
  const relayed = async (w, kind, params) => {
    const nonce = await ft.sigNonces(w.address);
    const action = relaySigning.makeAction(kind, { ...params, nonce, deadline: (await chainNow()) + 600 });
    const sig = await relaySigning.signAction(w, { chainId: cfg.chainId, contract: cfg.contract }, action);
    const json = Object.fromEntries(Object.entries(action).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
    return http(PASS, "/v1/relay", { method: "POST", body: JSON.stringify({ action: json, sig }) });
  };
  const waitSettled = async (eventId, wallet) => {
    for (const t0 = Date.now(); Date.now() - t0 < 30000; await new Promise((r) => setTimeout(r, 1500))) {
      const mine = await ft.ordersOf(eventId, wallet);
      if (mine.length && mine.every((o) => Number(o.state) !== 0)) return mine;
    }
    throw new Error("30 秒內沒有自動結算");
  };

  await check("手續費代付：粉絲只簽名，平台錢包送出提領；款項進粉絲錢包、手續費 0", async () => {
    const credit = await ft.credits(fanB.address);
    assert(credit > 0n, "小貝沒有待提領款項（前一項測試應該有）");
    const r = await relayed(fanB, relaySigning.KIND.withdraw, {});
    assert(r.status === 200, JSON.stringify(r.body));
    // 以代付交易所在的區塊比較（避免讀到快取的舊區塊）
    const before = await provider.getBalance(fanB.address, r.body.block - 1);
    const after = await provider.getBalance(fanB.address, r.body.block);
    assert(after - before === credit, `錢包增加 ${after - before}，應為 ${credit}`);
    return `提領 ${Number(credit) / 1e18} MEC，粉絲付出的手續費 0`;
  });

  await check("無障礙席：一般帳號拿不到無障礙通行證；輪椅使用者可買本人＋陪同 2 張", async () => {
    const denied = await http(PASS, "/v1/pass", { method: "POST", body: await passBody(fanA, 4, { access: true }) });
    assert(denied.status === 403 && denied.body.error.code === "NOT_ACCESSIBLE", JSON.stringify(denied.body));
    const zones = await ft.getZones(4);
    const zi = zones.findIndex((z) => z.accessible);
    assert(zi >= 0, "活動 #4 沒有無障礙席");
    const p = await http(PASS, "/v1/pass", { method: "POST", body: await passBody(wheel, 4, { access: true }) });
    assert(p.status === 200, JSON.stringify(p.body));
    await (await ft.connect(wheel).order(4, zi, 2, p.body.nullifier, p.body.expiry, p.body.pass, { value: zones[zi].price * 2n })).wait();
    await waitSettled(4, wheel.address);
    const mine = (await ft.getTickets(0, 10000)).filter((t) => t.owner === wheel.address);
    assert(mine.length === 2 && mine.filter((t) => t.companion).length === 1, "應有 1 張本人票、1 張陪同票");
    return "本人票＋陪同票各 1 張";
  });

  await check("退票期：主辦方開放（活動變更、免手續費），持票人用代付退票、全額退款", async () => {
    const now = await chainNow();
    await (await ft.connect(organizer).openRefundWindow(4, now + 3 * 86400, 0, 2)).wait();
    const t = (await ft.getTickets(0, 10000)).find((x) => Number(x.eventId) === 4 && x.owner === fanB.address && !x.used);
    assert(t, "小貝在活動 #4 沒有票");
    const before = await ft.credits(fanB.address);
    const r = await relayed(fanB, relaySigning.KIND.returnTicket, { a: t.tokenId });
    assert(r.status === 200, JSON.stringify(r.body));
    const zones = await ft.getZones(4);
    assert((await ft.credits(fanB.address)) - before === zones[Number(t.zone)].price, "退款金額不對");
    return `票券 #${t.tokenId} 全額退款 ${Number(zones[Number(t.zone)].price) / 1e18} MEC`;
  });

  await check("申訴：被取消票券的持票人申訴 → 主辦方回覆 → 本人看得到，公開只有件數", async () => {
    const t = (await ft.getTickets(0, 10000)).find((x) => Number(x.eventId) === 3 && x.owner === fanE.address && !x.used);
    assert(t, "小恩在活動 #3 沒有票");
    await (await ft.connect(organizer).revokeTicket(t.tokenId, 1)).wait();
    await new Promise((r) => setTimeout(r, 300)); // 身分驗證服務的鏈上查詢有 250ms 快取，馬上申訴會查不到剛發生的取消
    const sign = async (w, text) => {
      const ts = Math.floor(Date.now() / 1000);
      return { "x-ft-address": w.address, "x-ft-timestamp": String(ts), "x-ft-signature": await w.signMessage(text(ts)) };
    };
    const { keccak256, toUtf8Bytes } = require("ethers");
    const msg = "我是本人購票，沒有轉賣，請重新審查";
    const tokenId = Number(t.tokenId);
    let r = await http(PASS, `/v1/appeals/3/${tokenId}`, { method: "POST", body: JSON.stringify({ message: msg }),
      headers: await sign(fanE, (ts) => `FairTicket 申訴\n活動:3\n票號:${tokenId}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(msg))}`) });
    assert(r.status === 200, JSON.stringify(r.body));
    const reply = "已重新審查，確認誤判，將以指定轉讓補發";
    r = await http(PASS, `/v1/appeals/3/${tokenId}/reply`, { method: "POST", body: JSON.stringify({ reply }),
      headers: await sign(organizer, (ts) => `FairTicket 申訴回覆\n活動:3\n票號:${tokenId}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(reply))}`) });
    assert(r.status === 200, JSON.stringify(r.body));
    r = await http(PASS, "/v1/appeals/mine", { method: "POST", body: "{}", headers: await sign(fanE, (ts) => `FairTicket 我的申訴\n時間:${ts}`) });
    assert(r.body.appeals?.[0]?.reply === reply, JSON.stringify(r.body));
    const stats = await http(PASS, "/v1/appeals/3/stats");
    assert(stats.body.total >= 1 && stats.body.replied >= 1, JSON.stringify(stats.body));
    return `申訴 ${stats.body.total} 件、已回覆 ${stats.body.replied} 件`;
  });

  await check("多票區抽選 #6：截止 → 開獎 → 洗牌＋志願配位與公開資料重算一致", async () => {
    const [info0] = await ft.getEventInfo(6);
    const now = await chainNow();
    if (Number(info0.regEnd) > now) await http(PASS, "/v1/dev/time-travel", { method: "POST", body: JSON.stringify({ seconds: Number(info0.regEnd) - now + 5 }) });
    await (await ft.connect(fanB).closeRegistration(6)).wait();
    await http(PASS, "/v1/dev/mine", { method: "POST", body: JSON.stringify({ blocks: 6 }) });
    const { seed } = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "seed-event-6.localhost.json"), "utf8"));
    await (await ft.connect(organizer).revealSeed(6, seed)).wait();
    while (Number(await ft.statusOf(6)) === 3) await (await ft.connect(fanB).draw(6, 50)).wait();
    const [info] = await ft.getEventInfo(6);
    const regs = await ft.queryFilter(ft.filters.Registered(6), 0);
    const original = regs.sort((a, b) => Number(a.args.position) - Number(b.args.position))
      .map((l) => ({ wallet: l.args.wallet, pref1: Number(l.args.pref1), pref2: Number(l.args.pref2) }));
    const order = shuffle(original, info.randomness);
    const alloc = allocate(order, (await ft.getZones(6)).map((z) => Number(z.supply)));
    const q = await ft.getQueue(6, 0, 0, 100);
    assert(order.every((o, i) => o.wallet === q[i].wallet), "順序不一致");
    assert(alloc.every((a, i) => a === Number(q[i].assigned)), "配位不一致");
    const n0 = alloc.filter((a) => a === 0).length, n1 = alloc.filter((a) => a === 1).length;
    return `${original.length} 人：舞池區 ${n0}、座位區 ${n1}、候補 ${original.length - n0 - n1}`;
  });

  // G-9：風險儀表板的簽章綁定 AI 服務的部署代號與操作（與 ai/fairticket_ai/api.py 的 admin_message 一致）
  const aiHeaders = async (wallet, operation) => {
    const { deployment } = (await http(AI, "/v1/health")).body;
    const ts = Math.floor(Date.now() / 1000);
    const sig = await wallet.signMessage(`FairTicket 風險儀表板\n部署:${deployment}\n操作:${operation}\n活動:1\n時間:${ts}`);
    return { "x-ft-address": wallet.address, "x-ft-timestamp": String(ts), "x-ft-signature": sig };
  };

  await check("AI-1～AI-4：主辦方簽章後分析活動 #1，找出人頭集團", async () => {
    const r = await http(AI, "/v1/risk/1/recompute", { method: "POST", headers: await aiHeaders(organizer, "recompute") });
    assert(r.status === 200, JSON.stringify(r.body));
    const high = r.body.accounts.filter((a) => a.level === "high");
    const truth = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "sim-truth.localhost.json"), "utf8")).wallets;
    const tp = high.filter((a) => truth[a.wallet]?.isScalper).length;
    assert(high.every((a) => a.explanation && a.explanation.length <= 60), "缺少說明");
    // 非主辦方不能看
    const denied = await http(AI, "/v1/risk/1", { headers: await aiHeaders(fanA, "view") });
    assert(denied.status === 403, "非主辦方應被拒");
    const wrongOp = await http(AI, "/v1/risk/1", { headers: await aiHeaders(organizer, "review") });
    assert(wrongOp.status === 401, "別的操作的簽章應被拒（G-9）");
    return `高風險 ${high.length} 人，其中 ${tp} 人確實是人頭；範例說明：「${high[0]?.explanation}」`;
  });

  await check("AI-6：轉賣貼文比對鏈上票券與持有人風險分數", async () => {
    const samples = await http(AI, "/v1/posts/1/samples", { headers: await aiHeaders(organizer, "post-samples") });
    // 前 10 則是轉賣貼文，最後幾則是不該抓的反例（收票、原價讓票、假票號）
    const { samples: list, negatives } = samples.body;
    assert(samples.status === 200 && list.length >= 10 && negatives >= 1, "沒有範例貼文");
    const text = list[0];
    const check = async (body) => http(AI, "/v1/posts/1", { method: "POST", headers: await aiHeaders(organizer, "post-check"), body: JSON.stringify({ text: body }) });
    const r = await check(text);
    assert(r.status === 200, JSON.stringify(r.body));
    assert(r.body.parsed.is_resale, "轉賣貼文沒有被判成轉賣");
    const t = r.body.match.tickets.find((x) => x.tokenId === r.body.match.tokenId);
    assert(t && t.sameEvent, "沒有比對到票券");
    const buy = await check(list[list.length - negatives]); // 第一則反例：收票
    assert(buy.status === 200 && !buy.body.parsed.is_resale, "收票貼文被誤判成轉賣");
    return `「${text.slice(0, 24)}…」→ 票號 #${t.tokenId}，${r.body.method === "llm" ? "AI" : "規則"}解析，持有人風險 ${t.risk ? t.risk.score : "無"}；收票貼文判斷為不是轉賣`;
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 項通過`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
