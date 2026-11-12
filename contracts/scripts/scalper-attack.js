// AI-1～AI-3／DM-3：本機鏈紅隊重播；先啟動既有本機服務，不負責部署。
// ATTACK_PROFILE=baseline ATTACK_RING=20 ATTACK_MODE=lottery ATTACK_SEED=42 npm run attack
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const hre = require("hardhat");
const { computeNullifier, signPass } = require("../lib/signing");
const { attachFairTicket } = require("../lib/deploy");
const { DEMO_ACCOUNTS } = require("../lib/demo-accounts");
const ROOT = path.resolve(__dirname, "../..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stage = "檢查本機設定";

function localUrl(value) {
  const url = new URL(value);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.protocol !== "http:") {
    throw new Error("只允許本機 HTTP 服務");
  }
  return url.origin;
}

async function main() {
  const { ethers, network } = hre;
  if (network.config.chainId !== 31337) throw new Error("只能在本機鏈執行");
  if (network.config.url) localUrl(network.config.url);
  const profile = process.env.ATTACK_PROFILE || "baseline";
  const mode = process.env.ATTACK_MODE || "lottery";
  const seed = process.env.ATTACK_SEED || "42";
  const ai = localUrl(process.env.AI_URL || "http://localhost:8100");
  const pass = localUrl(process.env.PASS_URL || `http://localhost:${process.env.PASS_SERVICE_PORT || 8787}`);
  stage = "產生紅隊情境";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fairticket-redteam-"));
  let scenario;
  try {
    const out = path.join(tmp, "scenario.json");
    const args = [path.join(ROOT, "scripts/run-py.js"), "-m", "fairticket_ai.redteam", "--emit", profile, "--out", out, "--mode", mode, "--seed", seed];
    if (process.env.ATTACK_RING) args.push("--ring", process.env.ATTACK_RING);
    const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "pipe" });
    if (result.status !== 0) throw new Error("情境產生失敗，請檢查參數與 Python 環境");
    scenario = JSON.parse(fs.readFileSync(out, "utf8"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  stage = "連接本機既有合約";
  const provider = ethers.provider;
  const { chainId } = await provider.getNetwork();
  if (chainId !== 31337n) throw new Error("RPC 不是本機鏈");
  const salt = process.env.SECRET_SALT;
  if (!salt || !process.env.PASS_SIGNER_KEY) throw new Error("缺少簽章設定");
  const passSigner = new ethers.Wallet(process.env.PASS_SIGNER_KEY);
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/localhost.json"), "utf8"));
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  const organizer = signers[DEMO_ACCOUNTS.organizer.index];
  const ft = await attachFairTicket(hre, dep.address, deployer);
  let clock = (await provider.getBlock("latest")).timestamp;
  async function send(ts, fn) {
    clock = Math.max(ts, clock + 1, (await provider.getBlock("latest")).timestamp + 1);
    await provider.send("evm_setNextBlockTimestamp", [clock]);
    // 先出塊，讓估算交易時也讀到正確的鏈上時間。
    await provider.send("evm_mine", []);
    const receipt = await (await fn(clock)).wait();
    clock = (await provider.getBlock(receipt.blockNumber)).timestamp;
    return receipt;
  }
  const logs = (rc, name) => rc.logs.map((l) => {
    try { return ft.interface.parseLog(l); } catch { return null; }
  }).filter((l) => l?.name === name);
  const sc = scenario.event;
  const price = BigInt(sc.priceWei);
  // 最早一筆養錢包交易也必須在未來，不能把數月歷史壓成同一分鐘。
  const earliest = Math.min(0, ...scenario.funders.map((f) => f.createdAtSec), ...scenario.actors.flatMap((a) => a.fundings.map((f) => f.atSec)));
  const regOpen = clock + 60 - earliest;
  const regEnd = regOpen + sc.regDurationSec + scenario.actors.length * 3;
  const drawSeed = ethers.hexlify(ethers.randomBytes(32));
  const rc = await send(clock + 1, () => ft.connect(organizer).createEvent({
    mode: mode === "batch" ? 1 : 0, maxPerPerson: 1, royaltyBps: sc.royaltyBps,
    transferLimit: 1, onePerHolder: false, batchSecs: mode === "batch" ? sc.batchSecs : 0,
    regStart: regOpen, regEnd, revealDeadline: mode === "batch" ? 0 : regEnd + 3600,
    startTime: regEnd + sc.startAfterRegEndSec,
  }, [{ price, supply: sc.supply, accessible: false }], ethers.keccak256(drawSeed)));
  const eventId = Number(logs(rc, "EventCreated")[0].args.eventId);
  console.log(`活動 #${eventId}：${scenario.actors.length} 人，${sc.supply} 張票`);
  const wallet = (id) => new ethers.Wallet(ethers.id(`fairticket-attack:${eventId}:${id}`), provider);
  const funders = Object.fromEntries(scenario.funders.map((f) => [f.id, { ...f, w: wallet(f.id) }]));
  const actors = scenario.actors.map((a) => ({ ...a, w: wallet(a.id) }));
  async function makePass(w, id, ts) {
    const nullifier = computeNullifier(salt, `did:me:attack:${eventId}:${id}`, eventId);
    const expiry = ts + 300;
    return { nullifier, expiry, sig: await signPass(passSigner, { wallet: w.address, nullifier, eventId, expiry, chainId, contract: dep.address }) };
  }
  async function request(base, route, method, headers, body) {
    const res = await fetch(`${base}${route}`, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error("本機服務請求失敗");
    return res.json();
  }
  stage = "寫入活動名稱";
  const meta = { title: `鏈上黃牛攻擊測試 #${eventId}`, description: `紅隊情境：${profile}`, venue: "本機測試", organizer_name: "FairTicket 紅隊", poster_url: "", notice: "", zones: [{ name: "全區", color: "#ff3d8b" }] };
  const ts = Math.floor(Date.now() / 1000);
  await request(pass, `/v1/events/${eventId}`, "PUT", {
    "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": String(ts),
    "x-ft-signature": await organizer.signMessage(`FairTicket 活動資訊\n活動:${eventId}\n時間:${ts}\n內容:${ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(meta)))}`),
  }, JSON.stringify({ meta }));
  // 離線情境不扣手續費；只補足金主的支出預算，保留人頭收到的金額與來源。
  function budget(f) {
    const children = Object.values(funders).filter((c) => c.fundedBy === f.id);
    const outgoing = actors.flatMap((a) => a.fundings).filter((fd) => fd.funder === f.id);
    const need = children.reduce((n, c) => n + budget(c), 0n) + outgoing.reduce((n, fd) => n + BigInt(fd.wei), 0n) + BigInt(children.length + outgoing.length + 1) * ethers.parseEther("0.001");
    f.value = need > BigInt(f.balanceWei) ? need : BigInt(f.balanceWei);
    return f.value;
  }
  Object.values(funders).filter((f) => !f.fundedBy).forEach(budget);
  const actions = [];
  for (const f of Object.values(funders)) actions.push({ ts: regOpen + f.createdAtSec, run: () => (f.fundedBy ? funders[f.fundedBy].w : deployer).sendTransaction({ to: f.w.address, value: f.value }) });
  for (const a of actors) {
    for (const fd of a.fundings) actions.push({ ts: regOpen + fd.atSec, run: () => (fd.funder === "__exchange__" ? deployer : funders[fd.funder].w).sendTransaction({ to: a.w.address, value: BigInt(fd.wei) }) });
    actions.push({ ts: regOpen + a.regDelaySec, run: async (t) => {
      const p = await makePass(a.w, a.id, t);
      return mode === "batch" ? ft.connect(a.w).order(eventId, 0, 1, p.nullifier, p.expiry, p.sig, { value: price }) : ft.connect(a.w).register(eventId, p.nullifier, p.expiry, p.sig, { value: price });
    } });
  }
  stage = "依時間軸注資與購票";
  let done = 0;
  for (const act of actions.sort((a, b) => a.ts - b.ts)) {
    await send(act.ts, act.run);
    if (++done % 100 === 0) console.log(`已重播 ${done}/${actions.length} 筆交易`);
  }
  stage = "抽選或分批結算";
  const acquired = new Set();
  const post = [];
  const byWallet = new Map(actors.map((a) => [a.w.address.toLowerCase(), a]));
  function afterClaim(a, token, at) {
    acquired.add(a.id);
    a.token = token;
    if (a.releaseAfterClaimSec != null) post.push({ ts: at + a.releaseAfterClaimSec, run: () => ft.connect(a.w).releaseToPool(token) });
    if (a.transfer) post.push({ ts: at + a.transfer.afterSec, transfer: a });
  }
  if (mode === "batch") {
    while ((await ft.settlement(eventId)).cursor < await ft.ordersLength(eventId)) {
      try { await send(regEnd + 5, () => ft.settleBatch(eventId, 100)); }
      catch (e) {
        // 本機 keeper 可能搶先結算；只在已全部完成時接受競爭結果。
        if ((await ft.settlement(eventId)).cursor < await ft.ordersLength(eventId)) throw e;
      }
    }
    // 分段查詢，包含 keeper 已經結算的票券。
    const last = await provider.getBlockNumber();
    for (let from = rc.blockNumber; from <= last; from += 1000) {
      for (const l of await ft.queryFilter(ft.filters.OrderFilled(eventId), from, Math.min(from + 999, last))) {
        const a = byWallet.get(l.args.wallet.toLowerCase());
        afterClaim(a, l.args.firstTokenId, (await provider.getBlock(l.blockNumber)).timestamp);
      }
    }
  } else {
    await send(regEnd + 5, () => ft.closeRegistration(eventId));
    await provider.send("hardhat_mine", ["0x6"]);
    await send(regEnd + 20, () => ft.connect(organizer).revealSeed(eventId, drawSeed));
    while ((await ft.statusOf(eventId)) === 3n) await send(clock + 2, () => ft.draw(eventId, 100));
    const order = await ft.getQueue(eventId, 0, 0, actors.length);
    order.forEach((entry, position) => {
      const a = byWallet.get(entry.wallet.toLowerCase());
      if (position < sc.supply) post.push({ ts: regEnd + a.claimDelaySec, claim: a, position });
      else if (a.leaveQueue) post.push({ ts: regEnd + a.claimDelaySec, leave: a, position });
    });
  }
  for (const a of actors) if (a.sweep) post.push({ ts: regEnd + a.sweep.afterSec, sweep: a });
  stage = "領票、釋出、指定轉讓與回收";
  while (post.length) {
    post.sort((a, b) => a.ts - b.ts);
    const p = post.shift();
    if (p.claim) {
      const receipt = await send(p.ts, () => ft.connect(p.claim.w).claim(eventId, p.position));
      afterClaim(p.claim, logs(receipt, "TicketClaimed")[0].args.tokenId, clock);
    } else if (p.leave) {
      const entry = (await ft.getQueue(eventId, 0, p.position, 1))[0];
      if (!entry.settled && !entry.withdrawn) await send(p.ts, () => ft.connect(p.leave.w).leaveQueue(eventId, 0, p.position));
    } else if (p.transfer) {
      const a = p.transfer;
      const buyer = wallet(`buyer:${a.id}`);
      await send(p.ts, () => deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.01") }));
      await send(clock + 1, () => ft.connect(a.w).offerToFriend(a.token, buyer.address, 0));
      await send(clock + 1, async (t) => {
        const bp = await makePass(buyer, `buyer:${a.id}`, t);
        return ft.connect(buyer).acceptFriendOffer(a.token, bp.nullifier, bp.expiry, bp.sig);
      });
    } else if (p.sweep) {
      const a = p.sweep;
      if (await ft.credits(a.w.address) > 0n) await send(p.ts, () => ft.connect(a.w).withdraw());
      const balance = await provider.getBalance(a.w.address);
      const reserve = ethers.parseEther("0.001");
      const wanted = BigInt(a.sweep.wei);
      const value = wanted < balance - reserve ? wanted : balance - reserve;
      if (value <= 0n) throw new Error("回收錢包餘額不足");
      await send(p.ts, () => a.w.sendTransaction({ to: wallet("collector").address, value }));
    } else {
      const receipt = await send(p.ts, p.run);
      // 釋出會自動配給候補者；其後續行為也以真正取得票券的時間起算。
      for (const matched of logs(receipt, "TicketMatched")) {
        const a = byWallet.get(matched.args.buyer.toLowerCase());
        if (a && !acquired.has(a.id)) afterClaim(a, matched.args.tokenId, clock);
      }
    }
  }
  stage = "同步真鏈並重新評分";
  async function riskRequest(method, suffix = "") {
    const now = Math.floor(Date.now() / 1000);
    return request(ai, `/v1/risk/${eventId}${suffix}`, method, {
      "x-ft-address": organizer.address, "x-ft-timestamp": String(now),
      "x-ft-signature": await organizer.signMessage(`FairTicket 風險儀表板\n活動:${eventId}\n時間:${now}`),
    });
  }
  // recompute 內部同步補完事件與金流；再確認兩個游標都涵蓋最後一筆交易。
  const lastBlock = await provider.getBlockNumber();
  // 納入背景 keeper 配對的候補票，召回率分母以鏈上紀錄為準。
  for (let from = rc.blockNumber; from <= lastBlock; from += 1000) {
    for (const matched of await ft.queryFilter(ft.filters.TicketMatched(eventId), from, Math.min(from + 999, lastBlock))) {
      const a = byWallet.get(matched.args.buyer.toLowerCase());
      if (a) acquired.add(a.id);
    }
  }
  await riskRequest("POST", "/recompute");
  let synced = false;
  for (let i = 0; i < 30; i++) {
    const health = await request(ai, "/v1/health", "GET");
    if (health.chainSync?.logsCursor > lastBlock && health.chainSync?.scanCursor > lastBlock) { synced = true; break; }
    await sleep(1000);
  }
  if (!synced) throw new Error("索引器尚未同步完成");
  const result = await riskRequest("GET");
  const scores = new Map(result.accounts.map((a) => [a.wallet.toLowerCase(), a]));
  if (actors.some((a) => !scores.has(a.w.address.toLowerCase()))) throw new Error("評分缺少參與者");
  const high = (a) => scores.get(a.w.address.toLowerCase()).riskScore >= 80;
  const ring = actors.filter((a) => a.isScalper);
  const normal = actors.filter((a) => !a.isScalper);
  const got = ring.filter((a) => acquired.has(a.id));
  const ratio = (list) => `${list.filter(high).length}/${list.length}（${list.length ? (100 * list.filter(high).length / list.length).toFixed(1) : "0.0"}%）`;
  console.table({ "集團高風險比例": ratio(ring), "正常群體被標高風險": normal.filter(high).length, "有票黃牛召回": ratio(got) });
  console.log(`http://localhost:5173/o/risk/${eventId}`);
  if (normal.some(high)) process.exitCode = 1;
}

main().catch(() => {
  // 不輸出原始例外：RPC 例外可能包含完整交易、簽章或環境設定。
  console.error(`鏈上攻擊測試失敗：${stage}。請確認本機服務與參數。`);
  process.exitCode = 1;
});
