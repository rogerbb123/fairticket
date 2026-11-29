// 第 4 項（候補、轉讓、退票）＋取消可疑票券＋申訴：在 ME 測試網「體驗模式」合約用真交易走一遍，每一步留下區塊瀏覽器連結。
// 攻擊步驟先模擬取得合約的錯誤名稱，再強制送上鏈留下「被拒」的紀錄（與紅隊總表入場驗票實測的做法相同）。
//
// 前提：體驗模式的身分驗證服務在跑（FT_NETWORK=metestnetdemo npm --prefix pass-service start，含自動結算），
//       .env 的 DEPLOYER_KEY 有測試 MEC（資金來源；已列在 AI 的 KNOWN_EXCHANGE_WALLETS）。
// 用法：FLOW_STATE=<暫存檔> node scripts/testnet-transfer-flows.js
//   暫存檔存臨時錢包的私鑰（中斷後可接著做、最後回收測試幣），不要放在 repo 裡。結果表格印在最後，同時寫成 <暫存檔>.md。
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const req = (m) => require(require.resolve(m, { paths: [path.join(ROOT, "pass-service")] }));
const dotenv = req("dotenv");
dotenv.config({ path: path.join(ROOT, ".env.metestnetdemo"), quiet: true });
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });
const { Contract, FetchRequest, JsonRpcProvider, Wallet, NonceManager, parseEther, formatEther, keccak256, toUtf8Bytes } = req("ethers");
// ME 測試網的 HTTPS 閘道會擋沒有 User-Agent 的請求（403），ethers 在 Node 預設不帶（2026-11-28 實測）
const rpcReq = (url) => { const r = new FetchRequest(url); r.setHeader("user-agent", "FairTicket"); return r; };
const relaySigning = require("../contracts/lib/relay");
const { passAuthMessage } = require("../pass-service/src/signing");
const { findCosmosTx, explorerTxUrl } = require("../pass-service/src/explorer");

const PASS = process.env.PASS_URL || "http://localhost:8787";
const RPC = process.env.ME_EVM_RPC_URL || "https://beta-hub-8545.explorer-testnet.me";
const REST = process.env.ME_HUB_REST_URL || "https://beta-hub-1317.explorer-testnet.me";
const EXPLORER = "https://www.explorer-testnet.me";
const STATE = process.env.FLOW_STATE || path.join(os.tmpdir(), "ft-testnet-flows.json");
const PRICE = parseEther("0.001");
const UNIT = 10n ** 10n; // ME 測試網的金額必須是 10^10 wei 的整數倍
const FORCE_GAS = 600000n;

const rows = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };

async function http(p, opts = {}) {
  const res = await fetch(PASS + p, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function main() {
  const { body: cfg } = await http("/v1/config");
  // 本機鏈預演：npm run dev 後直接跑（資金來源用 Hardhat 公開測試帳號 #0，只能用在本機鏈）
  const LOCAL = cfg.chainId === 31337;
  assert(LOCAL || (cfg.chainId === 400 && cfg.network === "metestnetdemo"), `身分驗證服務不是體驗模式（${cfg.network}／${cfg.chainId}）`);
  const provider = new JsonRpcProvider(rpcReq(LOCAL ? "http://127.0.0.1:8545" : RPC), cfg.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const ft = new Contract(cfg.contract, cfg.abi, provider);
  const sourceKey = LOCAL ? Wallet.fromPhrase("test test test test test test test test test test test junk").privateKey : process.env.DEPLOYER_KEY;
  const source = new NonceManager(new Wallet(sourceKey, provider));
  const errName = (e) => { try { return ft.interface.parseError(e.data || e.info?.error?.data)?.name; } catch { return e.revert?.name || e.shortMessage; } };

  // ── 臨時錢包（存在暫存檔，可接續）──
  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { keys: {}, done: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 2), { mode: 0o600 });
  rows.push(...(st.rows || [])); // 接續執行：前面步驟的紀錄
  const W = {};
  for (const n of ["org", "A", "B", "C", "D", "X"]) {
    st.keys[n] ||= Wallet.createRandom().privateKey;
    W[n] = new NonceManager(new Wallet(st.keys[n], provider));
    W[n].address = await W[n].getAddress();
  }
  save();

  async function link(hash) {
    if (LOCAL) return "（本機鏈）";
    for (let i = 0; i < 10; i++) {
      const r = await findCosmosTx({ provider, restUrl: REST }, hash).catch(() => null);
      if (r?.hash) return `[${r.hash.slice(0, 8)}…](${explorerTxUrl(EXPLORER, r.hash)})`;
      await sleep(2000);
    }
    return "（找不到外層編號）";
  }
  async function record(step, expect, result, hash) {
    rows.push({ step, expect, result, hash, link: hash ? await link(hash) : "—" });
    st.rows = rows;
    save();
    console.log(`  ${result}  ${step}${hash ? `  ${hash}` : ""}`);
  }
  /** 送出交易，手續費額度多留 50%：ME 測試網估算後狀態一變（例如同一批的上一筆訂單剛上鏈）就可能不夠（2026-11-25 實測） */
  const send = async (c, fn, args, ov = {}) => c[fn](...args, { ...ov, gasLimit: ((await c[fn].estimateGas(...args, ov)) * 3n) / 2n });
  /** 正常步驟：送出、等確認、記錄 */
  async function ok(step, send) {
    const tx = await send();
    const rc = await tx.wait();
    await record(step, "成功", rc.status === 1 ? "✅ 成功" : "❌ 失敗", tx.hash);
    return rc;
  }
  /** 攻擊步驟：模擬取得錯誤名稱 → 強制送上鏈（被拒的紀錄） */
  async function rejected(step, expectErr, contract, fn, args, value = 0n) {
    let name = null;
    try { await contract[fn].staticCall(...args, { value }); } catch (e) { name = errName(e); }
    assert(name === expectErr, `${step}：預期 ${expectErr}，模擬結果 ${name || "成功"}`);
    let tx;
    try {
      // 直接送原始交易：transferFrom 在合約裡是 pure，ethers 會把它當成查詢而不送出
      tx = await contract.runner.sendTransaction({ to: cfg.contract, data: ft.interface.encodeFunctionData(fn, args), value, gasLimit: FORCE_GAS });
    } catch (e) {
      if (!LOCAL) throw e;
      return record(step, `\`${expectErr}\``, "✅ 被拒（本機鏈送出時就拒絕）", null); // Hardhat 不收會失敗的交易；測試網會收進區塊並標成失敗
    }
    const rc = await provider.waitForTransaction(tx.hash);
    await record(step, `\`${expectErr}\``, rc.status === 0 ? "✅ 被拒" : "❌ 竟然成功", tx.hash);
  }
  const passFor = async (w, eventId) => {
    const until = Math.floor(Date.now() / 1000) + 1800;
    const r = await http("/v1/pass", { method: "POST", body: JSON.stringify({ address: w.address, eventId, auth: { until, sig: await w.signMessage(passAuthMessage(w.address, until, cfg.deploymentId, cfg.contract)) } }) });
    assert(r.status === 200, `通行證：${JSON.stringify(r.body)}`);
    return r.body;
  };
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;
  const ticketsOf = async (eventId) => (await ft.getTickets(0, 100000)).filter((t) => Number(t.eventId) === eventId);
  const holderTicket = async (eventId, addr) => (await ticketsOf(eventId)).find((t) => t.owner.toLowerCase() === addr.toLowerCase() && !t.refunded);

  // ── 0. 入金（資金來源＝管理者錢包，AI 視為交易所）──
  if (!st.done.funded) {
    const plan = { org: "0.003", A: "0.004", B: "0.004", C: "0.004", D: "0.005", X: "0.001" };
    const txs = [];
    for (const [n, v] of Object.entries(plan)) txs.push(await source.sendTransaction({ to: W[n].address, value: parseEther(v) }));
    await Promise.all(txs.map((t) => t.wait()));
    st.done.funded = true; save();
    console.log("已入金 6 個臨時錢包");
  }

  // ── 1. 主辦方建立分批搶購活動：1 個票區、2 張、每人 1 張、轉讓 1 次、抽成 5% ──
  if (!st.eventId) {
    const now = await chainNow();
    const p = { mode: 1, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 10, regStart: now + 30, regEnd: now + 6 * 3600, startTime: now + 2 * 86400, revealDeadline: 0 };
    const c = ft.connect(W.org);
    const rc = await ok("主辦方建立分批搶購活動（2 張、每人 1 張、轉讓 1 次）", () => send(c, "createEvent", [p, [{ price: PRICE, supply: 2, accessible: false }], "0x" + "00".repeat(32)]));
    st.eventId = Number(rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === "EventCreated").args.eventId);
    save();
    // 活動資訊（主辦方簽章），網頁上看得懂這場是做什麼的
    const meta = { title: "紅隊測試：候補轉讓退票實測（請勿購買）", description: "第 4 項在 ME 測試網的實測活動。", venue: "", organizer_name: "FairTicket 測試", poster_url: "", notice: "" };
    const ts = Math.floor(Date.now() / 1000);
    // 與 web/src/lib/api.js 的 metaMessage 相同
    const metaMessage = (id, t, m) => `FairTicket 活動資訊\n活動:${id}\n時間:${t}\n內容:${keccak256(toUtf8Bytes(JSON.stringify(m)))}`;
    await http(`/v1/events/${st.eventId}`, { method: "PUT", body: JSON.stringify({ meta }), headers: { "x-ft-address": W.org.address, "x-ft-timestamp": String(ts), "x-ft-signature": await W.org.signMessage(metaMessage(st.eventId, ts, meta)) } }).catch(() => {});
  }
  const E = st.eventId;
  console.log(`活動 #${E}（體驗合約 ${cfg.contract}）`);
  const regStart = Number((await ft.getEventInfo(E))[0].regStart);
  if (LOCAL && (await chainNow()) < regStart) { await provider.send("evm_setNextBlockTimestamp", [regStart + 1]); await provider.send("evm_mine", []); }
  while ((await chainNow()) < regStart) await sleep(3000);

  // ── 2. A、B 各買 1 張（自動結算）→ 售完 ──
  for (const n of ["A", "B"]) {
    if (st.done[`order${n}`]) continue;
    const p = await passFor(W[n], E);
    await ok(`粉絲 ${n} 下單 1 張`, () => send(ft.connect(W[n]), "order", [E, 0, 1, p.nullifier, p.expiry, p.pass], { value: PRICE }));
    st.done[`order${n}`] = true; save();
  }
  for (const t0 = Date.now(); (await ticketsOf(E)).length < 2; await sleep(3000)) assert(Date.now() - t0 < 120000, "2 分鐘內沒有自動結算（身分驗證服務的 keeper 有在跑嗎？）");
  const tA = await holderTicket(E, W.A.address), tB = await holderTicket(E, W.B.address);
  if (!st.done.settled) { await record(`自動結算：A 拿到票 #${tA.tokenId}、B 拿到票 #${tB.tokenId}（售完）`, "—", "✅", null); st.done.settled = true; save(); }

  // ── 3. 售完後：C 不能下單（SoldOut），改加入原價候補（TR-2）──
  if (!st.done.soldOut) {
    const p = await passFor(W.C, E);
    await rejected("C-3／TR-9 售完後還想下單", "SoldOut", ft.connect(W.C), "order", [E, 0, 1, p.nullifier, p.expiry, p.pass], PRICE);
    await ok("TR-2 C 預付原價加入候補", () => send(ft.connect(W.C), "joinQueue", [E, 0, p.nullifier, p.expiry, p.pass], { value: PRICE }));
    st.done.soldOut = true; save();
  }

  // ── 4. 轉賣攻擊：NFT 標準轉帳、高於原價指定轉讓 ──
  if (!st.done.attacks) {
    await rejected("R-05 用 NFT 標準轉帳把票直接給買家", "TransferDisabled", ft.connect(W.A), "transferFrom", [W.A.address, W.X.address, tA.tokenId]);
    await rejected("R-06 以 1.5 倍原價指定轉讓", "PriceAboveFace", ft.connect(W.A), "offerToFriend", [tA.tokenId, W.D.address, (PRICE * 3n) / 2n]);
    st.done.attacks = true; save();
  }

  // ── 5. TR-3／TR-4：A 釋出 → 自動以原價配給候補第一位 C ──
  if (!st.done.release) {
    await ok(`TR-3 A 釋出票 #${tA.tokenId} 到候補池`, () => send(ft.connect(W.A), "releaseToPool", [tA.tokenId]));
    const owner = await ft.ownerOf(tA.tokenId);
    const credit = await ft.credits(W.A.address);
    assert(owner === W.C.address, `票 #${tA.tokenId} 沒有配給 C（現在是 ${owner}）`);
    await record(`TR-4 同一筆交易內以原價配給候補 C；A 待提領 ${formatEther(credit)} MEC（扣 5% 抽成）`, "—", "✅", null);
    st.done.release = true; save();
  }

  // ── 6. TR-6：B 以原價指定轉讓給朋友 D，D 帶通行證付款接手 ──
  if (!st.done.gift) {
    await ok(`TR-6 B 提出指定轉讓票 #${tB.tokenId} 給 D（原價）`, () => send(ft.connect(W.B), "offerToFriend", [tB.tokenId, W.D.address, PRICE]));
    const p = await passFor(W.D, E);
    await ok("TR-6 D 帶通行證付款接手（錢與票同一筆交換）", () => send(ft.connect(W.D), "acceptFriendOffer", [tB.tokenId, p.nullifier, p.expiry, p.pass], { value: PRICE }));
    assert((await ft.ownerOf(tB.tokenId)) === W.D.address, "D 沒有拿到票");
    st.done.gift = true; save();
  }

  // ── 7. TR-10：D 釋出後、還沒配對前取回 ──
  if (!st.done.reclaim) {
    await ok(`TR-10 D 釋出票 #${tB.tokenId}（候補沒人，留在池中）`, () => send(ft.connect(W.D), "releaseToPool", [tB.tokenId]));
    const pool = (await ft.getPool(E, 0)).map(Number);
    const idx = pool.indexOf(Number(tB.tokenId));
    assert(idx >= 0, "票不在候補池");
    await ok("TR-10 D 取回尚未配對的票", () => send(ft.connect(W.D), "reclaimFromPool", [tB.tokenId, idx]));
    assert((await ft.ownerOf(tB.tokenId)) === W.D.address, "沒有取回");
    st.done.reclaim = true; save();
  }

  // ── 8. RF-1／RF-2：主辦方開放退票期（手續費 10%），D 退票 ──
  if (!st.done.refund) {
    await rejected("RF-1 退票期手續費設 11%（上限 10%）", "InvalidParams", ft.connect(W.org), "openRefundWindow", [E, (await chainNow()) + 86400, 1100, 1]);
    const until = (await chainNow()) + 86400;
    await ok("RF-1 主辦方開放退票期（手續費 10%）", () => send(ft.connect(W.org), "openRefundWindow", [E, until, 1000, 1]));
    const before = await ft.credits(W.D.address);
    await ok(`RF-2 D 退票 #${tB.tokenId}`, () => send(ft.connect(W.D), "returnTicket", [tB.tokenId]));
    const got = (await ft.credits(W.D.address)) - before;
    assert(got === PRICE - PRICE / 10n, `退款 ${got}`);
    await record(`RF-2 D 拿回 ${formatEther(got)} MEC（原價扣 10% 手續費）`, "—", "✅", null);
    st.done.refund = true; save();
  }

  // ── 9. AD-1／AD-6：主辦方取消可疑票券（C 手上的票），C 全額退款 ──
  if (!st.done.revoke) {
    await rejected("AD-1 非主辦方想取消別人的票", "NotOrganizer", ft.connect(W.X), "revokeTicket", [tA.tokenId, 1]);
    const before = await ft.credits(W.C.address);
    await ok(`AD-1 主辦方以原因碼 1 取消票 #${tA.tokenId}`, () => send(ft.connect(W.org), "revokeTicket", [tA.tokenId, 1]));
    const got = (await ft.credits(W.C.address)) - before;
    assert(got === PRICE, `退款 ${got}`);
    await record(`AD-6 現任持票人 C 全額退款 ${formatEther(got)} MEC`, "—", "✅", null);
    st.done.revoke = true; save();
  }

  // ── 10. 申訴：C 申訴 → 主辦方回覆 → C 看得到、公開只有件數（G-8）──
  if (!st.done.appeal) {
    await sleep(1500); // 身分驗證服務查鏈有快取
    const sign = async (w, text) => { const ts = Math.floor(Date.now() / 1000); return { "x-ft-address": w.address, "x-ft-timestamp": String(ts), "x-ft-signature": await w.signMessage(text(ts)) }; };
    const id = Number(tA.tokenId);
    const msg = "我是本人購票，沒有轉賣，請重新審查";
    const fake = await http(`/v1/appeals/${E}/${id}`, { method: "POST", body: JSON.stringify({ message: msg }), headers: await sign(W.X, (ts) => `FairTicket 申訴\n活動:${E}\n票號:${id}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(msg))}`) });
    assert(fake.status >= 400, "冒充申訴竟然成功");
    let r = await http(`/v1/appeals/${E}/${id}`, { method: "POST", body: JSON.stringify({ message: msg }), headers: await sign(W.C, (ts) => `FairTicket 申訴\n活動:${E}\n票號:${id}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(msg))}`) });
    assert(r.status === 200, JSON.stringify(r.body));
    const reply = "已重新審查，確認誤判";
    r = await http(`/v1/appeals/${E}/${id}/reply`, { method: "POST", body: JSON.stringify({ reply, wallet: W.C.address }), headers: await sign(W.org, (ts) => `FairTicket 申訴回覆\n活動:${E}\n票號:${id}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(reply))}`) });
    assert(r.status === 200, JSON.stringify(r.body));
    const stats = (await http(`/v1/appeals/${E}/stats`)).body;
    await record(`G-8 冒充申訴被拒（${fake.status} ${fake.body.error?.code}）；本人申訴 → 主辦方回覆；公開只看得到 ${stats.total} 件、已回覆 ${stats.replied} 件`, "—", "✅", null);
    st.done.appeal = true; save();
  }

  // ── 11. 手續費代付提領：A 只簽名，平台錢包送出，款項進 A 的錢包 ──
  if (!st.done.withdraw) {
    const credit = await ft.credits(W.A.address);
    const nonce = await ft.sigNonces(W.A.address);
    const action = relaySigning.makeAction(relaySigning.KIND.withdraw, { nonce, deadline: (await chainNow()) + 600 });
    const sig = await relaySigning.signAction(W.A, { chainId: cfg.chainId, contract: cfg.contract }, action);
    const body = Object.fromEntries(Object.entries(action).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
    const r = await http("/v1/relay", { method: "POST", body: JSON.stringify({ action: body, sig }) });
    assert(r.status === 200, JSON.stringify(r.body));
    await record(`代付提領：A 只簽名，平台錢包送出，提領 ${formatEther(credit)} MEC`, "成功", "✅ 成功", r.body.hash || r.body.txHash);
    st.done.withdraw = true; save();
  }

  // ── 12. 其他人提領並把剩下的測試幣轉回資金來源 ──
  if (!st.done.refunded) {
    for (const n of ["B", "C", "D", "org"]) if ((await ft.credits(W[n].address)) > 0n) await (await ft.connect(W[n]).withdraw()).wait();
    const back = await source.getAddress();
    for (const n of ["org", "A", "B", "C", "D", "X"]) {
      const bal = await provider.getBalance(W[n].address);
      const fee = parseEther("0.0001");
      const v = bal > fee ? ((bal - fee) / UNIT) * UNIT : 0n;
      if (v > 0n) await (await W[n].sendTransaction({ to: back, value: v })).wait();
    }
    st.done.refunded = true; save();
    console.log("剩下的測試幣已轉回資金來源");
  }

  const md = [
    `活動 #${E}，體驗合約 \`${cfg.contract}\`（${new Date().toISOString().slice(0, 10)}）`,
    "",
    "| 步驟 | 預期 | 鏈上結果 | 瀏覽器（外層編號） | EVM 交易編號 |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.step} | ${r.expect} | ${r.result} | ${r.link} | ${r.hash ? `\`${r.hash}\`` : "—"} |`),
  ].join("\n");
  fs.writeFileSync(`${STATE}.md`, md + "\n");
  console.log("\n" + md);
}

main().catch((e) => {
  console.error("✗", e.message);
  process.exitCode = 1;
});
