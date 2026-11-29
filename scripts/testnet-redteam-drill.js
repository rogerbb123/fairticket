// 紅隊演練（DM-3）在 ME 測試網「體驗模式」實測：兩場抽選，各放 4 個正常粉絲（由水龍頭＝平台代付錢包發測試幣），
// 一場演練「共同金主」、一場演練「交易所入金」，各 5 個人頭。照真實時間等登記截止、開獎，等人頭自動處理完，再請 AI 分析。
// 預期：共同金主的人頭高風險；交易所入金抓不到（已知盲點）；正常粉絲 0 人高風險（水龍頭錢包列在 KNOWN_EXCHANGE_WALLETS）。
//
// 前提：體驗模式的身分驗證服務（FT_NETWORK=metestnetdemo npm --prefix pass-service start）與 AI 服務
//       （ai/ 目錄 FT_NETWORK=metestnetdemo uvicorn fairticket_ai.api:app --port 8100）都在跑；.env 的 DEPLOYER_KEY 有測試 MEC。
// 用法：FLOW_STATE=<暫存檔> node scripts/testnet-redteam-drill.js（暫存檔存臨時錢包私鑰與抽選種子，不要放在 repo）
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const req = (m) => require(require.resolve(m, { paths: [path.join(ROOT, "pass-service")] }));
const dotenv = req("dotenv");
dotenv.config({ path: path.join(ROOT, ".env.metestnetdemo"), quiet: true });
dotenv.config({ path: path.join(ROOT, ".env"), quiet: true });
const { Contract, FetchRequest, JsonRpcProvider, Wallet, NonceManager, parseEther, formatEther, hexlify, randomBytes, keccak256 } = req("ethers");
// ME 測試網的 HTTPS 閘道會擋沒有 User-Agent 的請求（403），ethers 在 Node 預設不帶（2026-11-28 實測）
const rpcReq = (url) => { const r = new FetchRequest(url); r.setHeader("user-agent", "FairTicket"); return r; };
const { passAuthMessage } = require("../pass-service/src/signing");
const { findCosmosTx, explorerTxUrl } = require("../pass-service/src/explorer");

const PASS = process.env.PASS_URL || "http://localhost:8787";
const AI = process.env.AI_URL || "http://localhost:8100";
const RPC = process.env.ME_EVM_RPC_URL || "https://beta-hub-8545.explorer-testnet.me";
const REST = process.env.ME_HUB_REST_URL || "https://beta-hub-1317.explorer-testnet.me";
const EXPLORER = "https://www.explorer-testnet.me";
const STATE = process.env.FLOW_STATE || path.join(os.tmpdir(), "ft-testnet-drill.json");
const PRICE = parseEther("0.001");
const UNIT = 10n ** 10n;
const REG_SECS = Number(process.env.DRILL_REG_SECS || 600);
const PLAN = [{ tactic: "baseline", label: "共同金主" }, { tactic: "exchange_noise", label: "交易所入金" }];
const NORMAL = 4;
const HEADS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function http(base, p, opts = {}) {
  const res = await fetch(base + p, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function main() {
  const { body: cfg } = await http(PASS, "/v1/config");
  assert(cfg.chainId === 400 && cfg.network === "metestnetdemo" && cfg.demoTools, `需要體驗模式的身分驗證服務（${cfg.network}，demoTools ${cfg.demoTools}）`);
  const aiHealth = (await http(AI, "/v1/health")).body;
  assert(aiHealth.deployment === cfg.deploymentId, `AI 服務的部署（${aiHealth.deployment}）和身分驗證服務（${cfg.deploymentId}）不同`);
  const provider = new JsonRpcProvider(rpcReq(RPC), 400, { staticNetwork: true, cacheTimeout: -1 });
  const ft = new Contract(cfg.contract, cfg.abi, provider);
  const source = new NonceManager(new Wallet(process.env.DEPLOYER_KEY, provider));
  const send = async (c, fn, args, ov = {}) => c[fn](...args, { ...ov, gasLimit: ((await c[fn].estimateGas(...args, ov)) * 3n) / 2n });

  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { keys: {}, done: {}, events: [], txs: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 2), { mode: 0o600 });
  const wallet = (n) => { st.keys[n] ||= Wallet.createRandom().privateKey; const w = new NonceManager(new Wallet(st.keys[n], provider)); w.address = new Wallet(st.keys[n]).address; return w; };
  const org = wallet("org");
  const fans = Array.from({ length: NORMAL }, (_, i) => wallet(`fan${i}`));
  save();
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;
  const keep = (k, hash) => { st.txs[k] = hash; save(); };

  // 1. 主辦方由管理者錢包（交易所）入金；正常粉絲向水龍頭（平台代付錢包）領測試幣
  if (!st.done.funded) {
    await (await source.sendTransaction({ to: org.address, value: parseEther("0.01") })).wait();
    for (const f of fans) {
      const r = await http(PASS, "/v1/demo/faucet", { method: "POST", body: JSON.stringify({ address: f.address }) });
      assert(r.status === 200, `水龍頭：${JSON.stringify(r.body)}`);
    }
    st.done.funded = true; save();
    log(`主辦方與 ${NORMAL} 個正常粉絲已有測試幣`);
  }

  // 2. 建兩場抽選（登記 REG_SECS 秒），種子存在暫存檔
  if (!st.events.length) {
    const now = await chainNow();
    for (const p of PLAN) {
      const seed = hexlify(randomBytes(32));
      const params = { mode: 0, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 0, regStart: now + 20, regEnd: now + REG_SECS, revealDeadline: now + REG_SECS + 3600, startTime: now + REG_SECS + 86400 };
      const tx = await send(ft.connect(org), "createEvent", [params, [{ price: PRICE, supply: 3, accessible: false }], keccak256(seed)]);
      const rc = await tx.wait();
      const id = Number(rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === "EventCreated").args.eventId);
      st.events.push({ ...p, id, seed }); keep(`create:${id}`, tx.hash);
      log(`活動 #${id}（${p.label}）已建立`);
    }
  }
  const regStart = Number((await ft.getEventInfo(st.events[0].id))[0].regStart);
  while ((await chainNow()) < regStart) await sleep(3000);

  // 3. 正常粉絲登記兩場；人頭演練
  for (const ev of st.events) {
    for (const [i, f] of fans.entries()) {
      const k = `reg:${ev.id}:${i}`;
      if (st.txs[k]) continue;
      const until = Math.floor(Date.now() / 1000) + 1800;
      const p = (await http(PASS, "/v1/pass", { method: "POST", body: JSON.stringify({ address: f.address, eventId: ev.id, auth: { until, sig: await f.signMessage(passAuthMessage(f.address, until, cfg.deploymentId, cfg.contract)) } }) })).body;
      assert(p.pass, `通行證：${JSON.stringify(p)}`);
      const tx = await send(ft.connect(f), "register", [ev.id, p.nullifier, p.expiry, p.pass], { value: PRICE });
      await tx.wait(); keep(k, tx.hash);
    }
    if (!st.done[`drill:${ev.id}`]) {
      const ts = Math.floor(Date.now() / 1000);
      const sig = await org.signMessage(`FairTicket 紅隊演練\n活動:${ev.id}\n時間:${ts}`);
      const r = await http(PASS, `/v1/demo/sybils/${ev.id}`, { method: "POST", body: JSON.stringify({ tactic: ev.tactic, count: HEADS }), headers: { "x-ft-address": org.address, "x-ft-timestamp": String(ts), "x-ft-signature": sig } });
      assert(r.status === 200, `演練：${JSON.stringify(r.body)}`);
      st.done[`drill:${ev.id}`] = true; ev.heads = r.body.wallets; ev.drillTx = r.body.txs?.[0]; save();
      log(`活動 #${ev.id}：${NORMAL} 個正常粉絲＋${HEADS} 個人頭（${ev.label}）已登記`);
    }
  }

  // 4. 等登記截止 → 結束登記 → 等開獎區塊 → 公開種子 → 排序
  const regEnd = Number((await ft.getEventInfo(st.events[0].id))[0].regEnd);
  for (let left; (left = regEnd - (await chainNow())) >= 0; await sleep(Math.min(30000, (left + 2) * 1000))) log(`等登記截止，還有 ${left} 秒`);
  for (const ev of st.events) {
    let status = Number(await ft.statusOf(ev.id));
    if (status === 1) { const tx = await send(ft.connect(org), "closeRegistration", [ev.id]); await tx.wait(); keep(`close:${ev.id}`, tx.hash); }
  }
  for (const ev of st.events) {
    const drawBlock = Number((await ft.getEventInfo(ev.id))[0].drawBlock);
    while ((await provider.getBlockNumber()) <= drawBlock) await sleep(3000);
    if (Number(await ft.statusOf(ev.id)) === 2) { const tx = await send(ft.connect(org), "revealSeed", [ev.id, ev.seed]); await tx.wait(); keep(`reveal:${ev.id}`, tx.hash); }
    while (Number(await ft.statusOf(ev.id)) === 3) { const tx = await send(ft.connect(org), "draw", [ev.id, 100]); await tx.wait(); keep(`draw:${ev.id}`, tx.hash); }
    log(`活動 #${ev.id} 已開獎`);
  }

  // 5. 等身分驗證服務把中籤的人頭處理完（領票；交易所入金領完立刻釋出）
  for (const ev of st.events) {
    for (const t0 = Date.now(); ; await sleep(5000)) {
      const d = (await http(PASS, `/v1/demo/sybils/${ev.id}`)).body.drill;
      if (d?.state === "done") { ev.drill = d; save(); log(`活動 #${ev.id} 人頭處理完：中籤 ${d.won}、完成 ${d.done}、失敗 ${d.failed}`); break; }
      assert(Date.now() - t0 < 10 * 60000, `活動 #${ev.id} 10 分鐘內沒處理完：${JSON.stringify(d)}`);
    }
  }

  // 6. AI 分析（G-9 簽章：綁定部署與操作）。AI 服務的背景同步要先追上最新區塊
  const aiHeaders = async (operation, id) => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = await org.signMessage(`FairTicket 風險儀表板\n部署:${aiHealth.deployment}\n操作:${operation}\n活動:${id}\n時間:${ts}`);
    return { "x-ft-address": org.address, "x-ft-timestamp": String(ts), "x-ft-signature": sig };
  };
  for (const ev of st.events) {
    let r;
    for (let i = 0; i < 40; i++) {
      r = await http(AI, `/v1/risk/${ev.id}/recompute`, { method: "POST", headers: await aiHeaders("recompute", ev.id) });
      if (r.status === 200 && r.body.accounts.length >= NORMAL + HEADS) break;
      log(`AI 還沒準備好（${r.status} ${r.body.detail?.message || `${r.body.accounts?.length ?? 0} 個帳號`}），30 秒後重試`);
      await sleep(30000);
    }
    assert(r.status === 200, JSON.stringify(r.body));
    const heads = new Set((ev.heads || []).map((a) => a.toLowerCase()));
    const fanSet = new Set(fans.map((f) => f.address.toLowerCase()));
    const count = (pred) => { const xs = r.body.accounts.filter(pred); return { high: xs.filter((a) => a.level === "high").length, medium: xs.filter((a) => a.level === "medium").length, total: xs.length }; };
    ev.ai = { heads: count((a) => heads.has(a.wallet.toLowerCase())), normal: count((a) => fanSet.has(a.wallet.toLowerCase())), all: r.body.accounts.length };
    save();
    log(`活動 #${ev.id}（${ev.label}）AI：人頭 ${JSON.stringify(ev.ai.heads)}、正常粉絲 ${JSON.stringify(ev.ai.normal)}`);
  }

  // 7. 正常粉絲與主辦方剩下的測試幣轉回資金來源（人頭的錢包由服務推導，留著不動）
  if (!st.done.refunded) {
    const back = await source.getAddress();
    for (const w of [org, ...fans]) {
      if ((await ft.credits(w.address)) > 0n) await (await send(ft.connect(w), "withdraw", [])).wait();
      const bal = await provider.getBalance(w.address);
      const v = bal > parseEther("0.0001") ? ((bal - parseEther("0.0001")) / UNIT) * UNIT : 0n;
      if (v > 0n) await (await w.sendTransaction({ to: back, value: v })).wait();
    }
    st.done.refunded = true; save();
  }

  // 8. 結果表
  const link = async (hash) => {
    if (!hash) return "—";
    for (let i = 0; i < 5; i++) { const r = await findCosmosTx({ provider, restUrl: REST }, hash).catch(() => null); if (r?.hash) return `[${r.hash.slice(0, 8)}…](${explorerTxUrl(EXPLORER, r.hash)})`; await sleep(2000); }
    return `\`${hash}\``;
  };
  const lines = [
    `體驗合約 \`${cfg.contract}\`，每場 ${NORMAL} 個正常粉絲（水龍頭發幣）＋${HEADS} 個人頭，3 張票`,
    "",
    "| 活動 | 手法 | 人頭：高／中風險 | 正常粉絲：高／中風險 | 中籤人頭處理 | 建立活動 | 第一個人頭登記 | 開獎 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const ev of st.events) {
    lines.push(`| #${ev.id} | ${ev.label} | ${ev.ai.heads.high}／${ev.ai.heads.medium}（共 ${ev.ai.heads.total}） | ${ev.ai.normal.high}／${ev.ai.normal.medium}（共 ${ev.ai.normal.total}） | 中籤 ${ev.drill.won}、完成 ${ev.drill.done}、失敗 ${ev.drill.failed} | ${await link(st.txs[`create:${ev.id}`])} | ${await link(ev.drillTx)} | ${await link(st.txs[`draw:${ev.id}`])} |`);
  }
  const md = lines.join("\n");
  fs.writeFileSync(`${STATE}.md`, md + "\n");
  console.log("\n" + md);
  log(`資金來源剩 ${formatEther(await provider.getBalance(await source.getAddress()))} MEC`);
}

main().catch((e) => {
  console.error("✗", e.message);
  process.exitCode = 1;
});
