// 搶票模擬（demo 用）：npm run rush（需先 npm run dev）
//
// 建立一場分批搶購活動（10 張票、每批 5 秒），模擬開賣瞬間：
//   - 1 支「搶票腳本」：開賣後 0.05 秒就送出
//   - 30 位手快的真人：開賣後 0.3～3.3 秒按下（第 1 批）
//   - 8 位慢一點的真人：開賣後 6～9 秒才按下（第 2 批）
// 結算後印出誰拿到票，再用同一套洗牌演算法模擬 2000 次，比較腳本與真人的中選率。
// 每個人的交易被包進「按下後的下一個區塊」（每秒一塊），同一區塊內有多筆訂單。
// 注意：訂單屬於哪一批，看的是「被包進的區塊」的時間，所以批次長度要是區塊時間的 2～3 倍以上
// （測試網約 5 秒一塊 → 建議每批 10～15 秒），否則批次尾端按下的人可能落到下一批。
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { computeNullifier, signPass } = require("../lib/signing");
const { attachFairTicket } = require("../lib/deploy");
const { report, writeReport } = require("../lib/rush");
const { replayBatch } = require("../lib/batch");
const { DEMO_ACCOUNTS } = require("../lib/demo-accounts");

const ROOT = path.join(__dirname, "..", "..");
const PASS = process.env.PASS_URL || `http://localhost:${process.env.PASS_SERVICE_PORT || 8787}`;
const SUPPLY = 10;
const BATCH_SECS = 5;
const LEAD_SECS = 60; // 活動建立後多久開賣（鏈上時間；模擬時直接快轉）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { ethers, network } = hre;
  if (network.config.chainId !== 31337) throw new Error("rush-sim 只能在本機鏈執行");
  const salt = process.env.SECRET_SALT;
  const passSigner = new ethers.Wallet(process.env.PASS_SIGNER_KEY);
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "localhost.json"), "utf8"));
  const provider = ethers.provider;
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  const organizer = signers[DEMO_ACCOUNTS.organizer.index];
  const ft = await attachFairTicket(hre, dep.address, deployer);
  const { chainId } = await provider.getNetwork();
  const price = ethers.parseEther("0.01");

  // ── 參與者 ──
  const mk = (tag, i, delay) => ({ tag, w: new ethers.Wallet(ethers.id(`fairticket-rush:${tag}:${i}`), provider), did: `did:me:rush:${tag}:${i}`, delay });
  const bot = mk("bot", 0, 0.05);
  const fast = Array.from({ length: 30 }, (_, i) => mk("fast", i, 0.3 + Math.random() * 3));
  const slow = Array.from({ length: 8 }, (_, i) => mk("slow", i, 6 + Math.random() * 3));
  const people = [bot, ...fast, ...slow];
  console.log(`準備 ${people.length} 個錢包…`);
  for (const p of people) await (await deployer.sendTransaction({ to: p.w.address, value: ethers.parseEther("0.2") })).wait();

  // ── 建立活動 ──
  const now = (await provider.getBlock("latest")).timestamp;
  const saleStart = now + LEAD_SECS;
  const params = {
    mode: 1, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: BATCH_SECS,
    regStart: saleStart, regEnd: saleStart + 86400, startTime: saleStart + 7 * 86400, revealDeadline: 0,
  };
  const rc = await (await ft.connect(organizer).createEvent(params, [{ price, supply: SUPPLY, accessible: false }], ethers.ZeroHash)).wait();
  const eventId = Number(rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "EventCreated").args.eventId);
  await putMeta(organizer, eventId).catch(() => console.log("（活動資訊沒有寫入：身分驗證服務沒有啟動？）"));
  console.log(`\n活動 #${eventId}「搶票模擬」：${SUPPLY} 張、每批 ${BATCH_SECS} 秒`);
  console.log(`  網頁：http://localhost:5173/e/${eventId}`);

  // ── 開賣前：先簽好通行證（實際上粉絲也會先完成身分確認） ──
  for (const p of people) {
    const nullifier = computeNullifier(salt, p.did, eventId);
    const expiry = saleStart + 400;
    p.pass = { nullifier, expiry, sig: await signPass(passSigner, { wallet: p.w.address, nullifier, eventId, expiry, chainId, contract: dep.address }) };
  }
  // 交易也先簽好，開賣時只需廣播（搶票程式就是這樣做；真人則是按下按鈕的時間）
  const fee = await provider.getFeeData();
  for (const p of people) {
    const req = await ft.connect(p.w).order.populateTransaction(eventId, 0, 1, p.pass.nullifier, p.pass.expiry, p.pass.sig, { value: price });
    p.raw = await p.w.signTransaction({
      ...req, chainId, nonce: await provider.getTransactionCount(p.w.address), gasLimit: 400000n, type: 2,
      maxFeePerGas: fee.maxFeePerGas * 2n, maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    });
  }

  // ── 開賣：依「按下的時間」把交易包進對應秒數的區塊（按下後的下一個區塊，每秒一塊） ──
  // 本機鏈的時間戳記會被背景出塊推快，所以這裡明確指定每個區塊的時間，結果才準確且可重現。
  console.log("  開賣！（鏈上時間快轉到開賣時刻）");
  const bySecond = new Map();
  for (const p of people) {
    const k = Math.ceil(p.delay);
    if (!bySecond.has(k)) bySecond.set(k, []);
    bySecond.get(k).push(p);
  }
  await provider.send("evm_setAutomine", [false]);
  try {
    for (const k of [...bySecond.keys()].sort((x, y) => x - y)) {
      for (const p of bySecond.get(k)) {
        try {
          p.tx = await provider.broadcastTransaction(p.raw);
        } catch (e) {
          p.error = e.shortMessage || e.message;
        }
      }
      // 用 setNextBlockTimestamp（會一併校正本機鏈時鐘），不要用 evm_mine 帶時間參數，否則 eth_call 的時間會和區塊不一致
      await provider.send("evm_setNextBlockTimestamp", [saleStart + k]);
      await provider.send("evm_mine", []);
    }
  } finally {
    await provider.send("evm_setAutomine", [true]);
  }
  await Promise.all(people.filter((p) => p.tx).map((p) => p.tx.wait()));

  // ── 結算（身分驗證服務的 keeper 通常會先處理；這裡補上，互相衝突的交易直接忽略） ──
  console.log("  結算中…");
  for (let i = 0; i < 60; i++) {
    const s = await ft.settlement(eventId);
    if (s.cursor >= (await ft.ordersLength(eventId))) break;
    try { await (await ft.connect(deployer).settleBatch(eventId, 50)).wait(); } catch { await sleep(1000); }
  }

  // ── 結果 ──
  const filled = new Set((await ft.queryFilter(ft.filters.OrderFilled(eventId))).map((l) => l.args.wallet));
  const ordered = await ft.queryFilter(ft.filters.Ordered(eventId));
  const batchOf = new Map(ordered.map((l) => [l.args.wallet, Number(l.args.batch)]));
  const group = (list) => {
    const got = list.filter((p) => filled.has(p.w.address)).length;
    return `${got}/${list.length} 人拿到票`;
  };
  console.log("\n══════ 本次結果 ══════");
  console.log(`  搶票腳本（開賣後 0.05 秒，第 ${batchOf.get(bot.w.address) + 1} 批）：${filled.has(bot.w.address) ? "拿到票" : "沒拿到（全額退款）"}`);
  console.log(`  手快的真人（0.3～3.3 秒）：${group(fast)}`);
  console.log(`  慢一點的真人（6～9 秒）：${group(slow)}`);
  const failed = people.filter((p) => p.error);
  if (failed.length) console.log(`  下單失敗 ${failed.length} 筆（例如：${failed[0].error}）`);

  // ── 2000 次模擬：同一批的訂單、隨機的區塊雜湊 ──
  const first = ordered.filter((l) => Number(l.args.batch) === batchOf.get(bot.w.address)).map((l) => ({ wallet: l.args.wallet, zone: 0, qty: 1 }));
  const N = 2000;
  let botWins = 0, humanWins = 0;
  for (let k = 0; k < N; k++) {
    const { filled: f } = replayBatch(first, ethers.hexlify(ethers.randomBytes(32)), { 0: SUPPLY });
    const set = new Set(f.map((o) => o.wallet));
    if (set.has(bot.w.address)) botWins++;
    humanWins += f.length - (set.has(bot.w.address) ? 1 : 0);
  }
  const humans = first.length - 1;
  console.log(`\n══════ ${N} 次模擬（第 1 批 ${first.length} 筆訂單搶 ${SUPPLY} 張） ══════`);
  console.log(`  搶票腳本中選率：${((botWins / N) * 100).toFixed(1)}%`);
  console.log(`  第 1 批真人平均中選率：${((humanWins / N / humans) * 100).toFixed(1)}%`);
  console.log(`  第 2 批之後：只能買第 1 批剩下的票`);
  console.log(`\n→ 腳本比真人快 0.25～3.25 秒，但落在同一批，中選率一樣；準時按下的人一定贏晚到的人。`);
  console.log(`  公開驗證：http://localhost:5173/verify/${eventId}`);
  if (process.env.RUSH_OUT) {
    const result = await report({ ft, provider, dep, source: "local-sim", network: network.name, chainId, eventId,
      saleStart, batchSecs: BATCH_SECS, supply: SUPPLY, priceMec: ethers.formatEther(price),
      people: people.map((p, i) => ({ id: `${p.tag === "fast" ? "sim" : p.tag === "slow" ? "late" : "bot"}-${i}`,
        kind: p.tag === "fast" ? "sim" : p.tag === "slow" ? "late" : "bot", wallet: p.w.address,
        pressAt: p.delay, txHash: p.tx?.hash, error: p.error ? "廣播失敗" : null })) });
    writeReport(process.env.RUSH_OUT, result);
  }
}

/** 以主辦方簽章寫入活動名稱（與網頁 putEventMeta 相同格式） */
async function putMeta(organizer, eventId) {
  const { keccak256, toUtf8Bytes } = hre.ethers;
  const meta = {
    title: `搶票模擬 #${eventId}`, description: "npm run rush 建立的示範活動：1 支搶票腳本、30 位手快的真人、8 位慢一點的真人同時搶 10 張票。",
    venue: "線上", organizer_name: "FairTicket 示範", poster_url: "", notice: "", zones: [{ name: "全區", color: "#ff5a1f" }],
  };
  const ts = Math.floor(Date.now() / 1000);
  const msg = `FairTicket 活動資訊\n活動:${eventId}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(JSON.stringify(meta)))}`;
  const sig = await organizer.signMessage(msg);
  const res = await fetch(`${PASS}/v1/events/${eventId}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": String(ts), "x-ft-signature": sig },
    body: JSON.stringify({ meta }),
  });
  if (!res.ok) throw new Error(String(res.status));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
