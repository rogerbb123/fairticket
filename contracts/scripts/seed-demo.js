// 本機 demo 種子資料：只能在 Hardhat 本機鏈（chainId 31337）執行，會快轉鏈上時間。
//
// 建立三場活動：
//   #1 資管系迎新晚會：依 ai/data/scenario.json 重播 200 位正常用戶＋1 個人頭集團，已抽選完畢（AI 偵測示範）
//   #2 校園演唱會：登記中，給現場 demo 從登記開始操作
//   #3 社團成果發表會：已抽選，demo 粉絲帳號都持有票券（入場碼、驗票、釋出示範）
//   #4 冬季星光演唱會：分批搶購、三個票區，搖滾區已售完（候補示範），其他區可現場購買
//   #5 跨年晚會：分批搶購，約 5 分鐘後開賣（開賣倒數與搶票示範；可搭配 npm run rush）
//   #6 畢業舞會：多票區抽選（第一、第二志願），登記中
//   #7 系際籃球冠軍賽（兩天後開賣）、#8 票務公平講座（現在就能報名）
//   #9 期末音樂會（候補示範）：已售完，小安、小晴有票，小貝候補第 1 位、阿德第 2 位；小恩沒有票也還沒候補（現場自己按「加入候補」）
//
// 用法：npx hardhat run scripts/seed-demo.js --network localhost
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { computeNullifier, signPass } = require("../lib/signing");
const { DEMO_ACCOUNTS, mockDid } = require("../lib/demo-accounts");
const { attachFairTicket } = require("../lib/deploy");

const ROOT = path.join(__dirname, "..", "..");
const DEPLOY_DIR = path.join(ROOT, "deployments");
// 活動開始時間取「之後的第一個台北時間晚上 7 點」：活動頁不會出現凌晨 3:17 開演這種時間（只往後調，不影響各階段的先後）
const evening = (t) => {
  const TPE = 8 * 3600, DAY = 86400;
  const at = Math.floor((t + TPE) / DAY) * DAY - TPE + 19 * 3600;
  return at >= t ? at : at + DAY;
};
const SCENARIO = process.env.SCENARIO || path.join(ROOT, "ai", "data", "scenario.json");

async function main() {
  const { ethers, network } = hre;
  if (network.config.chainId !== 31337) throw new Error("seed-demo 只能在本機鏈執行");
  const salt = process.env.SECRET_SALT;
  const signerKey = process.env.PASS_SIGNER_KEY;
  if (!salt || !signerKey) throw new Error("請在 .env 設定 SECRET_SALT 與 PASS_SIGNER_KEY");
  const passSigner = new ethers.Wallet(signerKey);

  const dep = JSON.parse(fs.readFileSync(path.join(DEPLOY_DIR, "localhost.json"), "utf8"));
  const provider = ethers.provider;
  const signers = await ethers.getSigners();
  const acct = (name) => signers[DEMO_ACCOUNTS[name].index];
  const deployer = acct("admin");
  const organizer = acct("organizer");
  const gate = acct("gate");
  const ft = await attachFairTicket(hre, dep.address, deployer);
  const { chainId } = await provider.getNetwork();

  // ── 時間工具：依序設定下一個區塊的時間 ──
  let clock = (await provider.getBlock("latest")).timestamp;
  async function at(ts) {
    // 其他程式（例如已在執行的身分驗證服務每 5 秒出塊）可能已經推進了鏈上時間
    clock = Math.max(clock, (await provider.getBlock("latest")).timestamp);
    if (ts <= clock) ts = clock + 1;
    await provider.send("evm_setNextBlockTimestamp", [ts]);
    clock = ts;
    return ts;
  }
  async function send(ts, txPromiseFactory) {
    const t = await at(ts);
    const tx = await txPromiseFactory(t);
    await tx.wait();
    return t;
  }
  async function makePass(wallet, did, eventId, ts) {
    const nullifier = computeNullifier(salt, did, eventId);
    const expiry = ts + 300;
    const sig = await signPass(passSigner, { wallet, nullifier, eventId, expiry, chainId, contract: dep.address });
    return { nullifier, expiry, sig };
  }
  /** 抽選活動：舊版扁平參數（price、supply）轉成單一票區 */
  async function createEvent(ts, { price, supply, ...rest }) {
    const seed = ethers.hexlify(ethers.randomBytes(32));
    const p = { mode: 0, transferLimit: 1, onePerHolder: false, batchSecs: 0, ...rest };
    let eventId;
    await send(ts, async () => {
      const tx = await ft.connect(organizer).createEvent(p, [{ price, supply, accessible: false }], ethers.keccak256(seed));
      const rc = await tx.wait();
      eventId = rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "EventCreated").args.eventId;
      return tx;
    });
    return { eventId: Number(eventId), seed };
  }
  async function drawAll(eventId, seed, regEnd) {
    await send(regEnd + 5, () => ft.closeRegistration(eventId));
    await provider.send("hardhat_mine", ["0x6"]);
    clock = (await provider.getBlock("latest")).timestamp;
    await send(clock + 12, () => ft.connect(organizer).revealSeed(eventId, seed));
    while ((await ft.statusOf(eventId)) === 3n) await send(clock + 2, () => ft.draw(eventId, 100));
  }

  const meta = {};
  const seeds = {};
  const mockIdentities = {};
  for (const [name, a] of Object.entries(DEMO_ACCOUNTS)) {
    mockIdentities[signers[a.index].address.toLowerCase()] = { did: a.did, kyc: a.kyc, hasMeId: a.hasMeId, label: name, ...(a.accessible ? { accessible: true } : {}) };
  }

  // ═════════════ 活動 #1：AI 偵測示範（重播模擬情境） ═════════════
  const scenario = JSON.parse(fs.readFileSync(SCENARIO, "utf8"));
  const sc = scenario.event;
  const price = BigInt(sc.priceWei);
  const base = clock + 60;
  const regOpen = base + sc.daysBeforeOpen * 86400;
  const regEnd = regOpen + sc.regDurationSec;
  const startTime = regEnd + sc.startAfterRegEndSec;
  console.log(`活動 #1：重播 ${scenario.actors.length} 位登記者（情境 seed=${scenario.seed}）`);

  const ev1 = await createEvent(base, {
    price, supply: sc.supply, maxPerPerson: 1, royaltyBps: sc.royaltyBps,
    regStart: regOpen, regEnd, revealDeadline: regEnd + 3600, startTime,
  });
  await send(base + 1, () => ft.connect(organizer).setGate(ev1.eventId, gate.address, true));
  meta[ev1.eventId] = { title: sc.title, category: "theatre", description: sc.description, venue: sc.venue, organizer_name: "資管系學會", poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/e/e9/Don_Quijote_in_Teatro_Teresa_Carre%C3%B1o.jpg/1280px-Don_Quijote_in_Teatro_Teresa_Carre%C3%B1o.jpg" };
  seeds[ev1.eventId] = ev1.seed;

  const wallet = (id) => new ethers.Wallet(ethers.id(`fairticket-sim:${id}`), provider);
  const funders = Object.fromEntries(scenario.funders.map((f) => [f.id, { ...f, w: wallet(f.id) }]));
  const actors = scenario.actors.map((a) => ({ ...a, w: wallet(a.id), did: `did:me:sim:${a.id}` }));
  const truth = {};
  for (const a of actors) {
    truth[a.w.address.toLowerCase()] = { actorId: a.id, role: a.role, isScalper: a.isScalper, group: a.group };
    mockIdentities[a.w.address.toLowerCase()] = { did: a.did, kyc: true, hasMeId: true, label: `sim-${a.role}` };
  }

  // 依時間排序的動作：金主入金 → 金主注資登記者 → 登記
  const actions = [];
  for (const f of Object.values(funders)) {
    // fundedBy 為 null 代表從交易所（本機以部署者帳號代替）入金；否則是多層注資（金主 → 中間錢包）
    const src = f.fundedBy ? funders[f.fundedBy].w : deployer;
    actions.push({ ts: regOpen + f.createdAtSec, run: () => src.sendTransaction({ to: f.w.address, value: BigInt(f.balanceWei) }) });
  }
  for (const a of actors) {
    for (const fd of a.fundings) {
      // "__exchange__" 代表交易所熱錢包，本機以部署者帳號代替
      const src = fd.funder === "__exchange__" ? deployer : funders[fd.funder].w;
      actions.push({ ts: regOpen + fd.atSec, run: () => src.sendTransaction({ to: a.w.address, value: BigInt(fd.wei) }) });
    }
    actions.push({
      ts: regOpen + a.regDelaySec,
      run: async (t) => {
        const p = await makePass(a.w.address, a.did, ev1.eventId, t);
        return ft.connect(a.w).register(ev1.eventId, p.nullifier, p.expiry, p.sig, { value: price });
      },
    });
  }
  actions.sort((x, y) => x.ts - y.ts);
  let done = 0;
  for (const act of actions) {
    await send(act.ts, act.run);
    if (++done % 100 === 0) console.log(`  ${done}/${actions.length} 筆交易`);
  }

  await drawAll(ev1.eventId, ev1.seed, regEnd);
  const order = await ft.getQueue(ev1.eventId, 0, 0, 2000);
  const byWallet = Object.fromEntries(actors.map((a) => [a.w.address, a]));
  const post = [];
  order.forEach((entry, position) => {
    const a = byWallet[entry.wallet];
    if (position < sc.supply) {
      const claimAt = regEnd + a.claimDelaySec;
      post.push({ ts: claimAt, kind: "claim", a, position });
      if (a.releaseAfterClaimSec != null) post.push({ ts: claimAt + a.releaseAfterClaimSec, kind: "release", a });
    } else if (a.leaveQueue) {
      post.push({ ts: regEnd + a.claimDelaySec, kind: "leave", a, position });
    }
  });
  post.sort((x, y) => x.ts - y.ts);
  const tokenOf = {};
  for (const p of post) {
    if (p.kind === "claim") {
      await send(p.ts, async () => {
        const tx = await ft.connect(p.a.w).claim(ev1.eventId, p.position);
        const rc = await tx.wait();
        tokenOf[p.a.id] = rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "TicketClaimed").args.tokenId;
        return tx;
      });
    } else if (p.kind === "release") {
      await send(p.ts, () => ft.connect(p.a.w).releaseToPool(tokenOf[p.a.id]));
    } else {
      // 候補者可能已在前面被配到票，先確認仍在候補中
      const e = (await ft.getQueue(ev1.eventId, 0, p.position, 1))[0];
      if (!e.settled && !e.withdrawn) await send(p.ts, () => ft.connect(p.a.w).leaveQueue(ev1.eventId, 0, p.position));
    }
  }
  console.log(`  活動 #1 完成：${order.length} 位登記、${sc.supply} 張票、${post.filter((p) => p.kind === "release").length} 次釋出`);

  // ═════════════ 活動 #2：登記中（現場 demo） ═════════════
  const now2 = clock + 60;
  const ev2 = await createEvent(now2, {
    price: ethers.parseEther("0.01"), supply: 3, maxPerPerson: 1, royaltyBps: 500,
    regStart: now2 + 5, regEnd: now2 + 86400, revealDeadline: now2 + 86400 + 3600, startTime: evening(now2 + 7 * 86400),
  });
  await send(now2 + 1, () => ft.connect(organizer).setGate(ev2.eventId, gate.address, true));
  for (const [i, name] of ["extra1", "extra2", "extra3"].entries()) {
    const s = acct(name);
    await send(now2 + 10 + i, async (t) => {
      const p = await makePass(s.address, DEMO_ACCOUNTS[name].did, ev2.eventId, t);
      return ft.connect(s).register(ev2.eventId, p.nullifier, p.expiry, p.sig, { value: ethers.parseEther("0.01") });
    });
  }
  meta[ev2.eventId] = {
    title: "校園演唱會", category: "concert", description: "年度校園演唱會，只有 3 張票。登記期間結束後在鏈上公平抽選，未中籤自動進入候補，可隨時全額退款。",
    venue: "操場主舞台", organizer_name: "學生會", poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d1/Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg/1280px-Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg",
  };
  seeds[ev2.eventId] = ev2.seed;

  // ═════════════ 活動 #3：demo 粉絲都持有票 ═════════════
  const now3 = clock + 60;
  const ev3 = await createEvent(now3, {
    price: ethers.parseEther("0.01"), supply: 10, maxPerPerson: 1, royaltyBps: 500,
    regStart: now3 + 10, regEnd: now3 + 600, revealDeadline: now3 + 600 + 3600, startTime: evening(now3 + 30 * 86400),
  });
  await send(now3 + 1, () => ft.connect(organizer).setGate(ev3.eventId, gate.address, true));
  const demoFans = ["fanA", "fanB", "fanC", "fanD", "fanE"];
  for (const [i, name] of demoFans.entries()) {
    const s = acct(name);
    await send(now3 + 20 + i, async (t) => {
      const p = await makePass(s.address, DEMO_ACCOUNTS[name].did, ev3.eventId, t);
      return ft.connect(s).register(ev3.eventId, p.nullifier, p.expiry, p.sig, { value: ethers.parseEther("0.01") });
    });
  }
  await drawAll(ev3.eventId, ev3.seed, now3 + 600);
  const q3 = await ft.getQueue(ev3.eventId, 0, 0, 100);
  for (const [position, e] of q3.entries()) {
    const s = signers.find((x) => x.address === e.wallet);
    await send(clock + 2, () => ft.connect(s).claim(ev3.eventId, position));
  }
  meta[ev3.eventId] = {
    title: "社團成果發表會", category: "exhibition", description: "吉他社、熱舞社、街舞社期末聯合成果展。demo 帳號已持有票券，可直接展示入場碼與驗票。",
    venue: "學生活動中心 B1 展演廳", organizer_name: "課外活動指導組", poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4f/Kratzen_at_Puch_Open_Air_2024_02.jpg/1280px-Kratzen_at_Puch_Open_Air_2024_02.jpg",
    sections: [
      { title: "演出陣容", text: "吉他社：原創曲三首。熱舞社：期末大秀。街舞社：Battle 表演賽。", images: [] },
      { title: "交通資訊", text: "學生活動中心 B1，從正門進入後左轉電梯下樓。", images: [] },
    ],
  };
  seeds[ev3.eventId] = ev3.seed;

  // ═════════════ 活動 #4：分批搶購（搖滾區已售完） ═════════════
  /** 分批搶購活動 */
  async function createBatch(ts, params, zones) {
    let eventId;
    await send(ts, async () => {
      const p = { mode: 1, revealDeadline: 0, ...params };
      const tx = await ft.connect(organizer).createEvent(p, zones.map((z) => ({ accessible: false, ...z })), ethers.ZeroHash);
      const rc = await tx.wait();
      eventId = rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "EventCreated").args.eventId;
      return tx;
    });
    return Number(eventId);
  }
  /** 多筆訂單包進同一個區塊（模擬開賣瞬間湧入）：暫停自動出塊 → 送出 → 指定時間出塊 */
  async function ordersInBlock(ts, list) {
    const t = await at(ts);
    await provider.send("evm_setAutomine", [false]);
    const txs = [];
    try {
      for (const o of list) {
        const p = await makePass(o.w.address, o.did, o.eventId, t);
        txs.push(await ft.connect(o.w).order(o.eventId, o.zone, o.qty, p.nullifier, p.expiry, p.sig, { value: o.price * BigInt(o.qty), gasLimit: 400000 }));
      }
      await provider.send("evm_mine", []); // 時間已由 at() 用 evm_setNextBlockTimestamp 設定（會一併校正本機鏈時鐘）
    } finally {
      await provider.send("evm_setAutomine", [true]);
    }
    for (const tx of txs) await tx.wait();
  }
  /** 本機代替身分驗證服務的自動結算 */
  async function settleAll(eventId) {
    for (let guard = 0; guard < 500; guard++) {
      const s = await ft.settlement(eventId);
      if (s.cursor >= (await ft.ordersLength(eventId))) return;
      await send(clock + 1, () => ft.connect(deployer).settleBatch(eventId, 40));
    }
  }

  const P4 = [ethers.parseEther("0.03"), ethers.parseEther("0.02"), ethers.parseEther("0.01")];
  const now4 = clock + 60;
  const sale4 = now4 + 120;
  const ev4 = await createBatch(now4, {
    maxPerPerson: 4, royaltyBps: 500, transferLimit: 1, onePerHolder: true, batchSecs: 5,
    regStart: sale4, regEnd: sale4 + 7 * 86400, startTime: evening(sale4 + 14 * 86400),
  }, [
    // 看台是「系統配區」：合約 1 個票區 120 張，左區 60、右區 60 依序配（活動資訊的 areas）
    { price: P4[0], supply: 6 }, { price: P4[1], supply: 30 }, { price: P4[2], supply: 120 }, { price: P4[2], supply: 4, accessible: true },
    // 同價位的另一半場地（座位圖上的 B 區／右區）：票區編號接在後面，前 4 區的編號不變
    { price: P4[0], supply: 6 }, { price: P4[1], supply: 30 },
  ]);
  await send(now4 + 1, () => ft.connect(organizer).setGate(ev4, gate.address, true));
  // 30 位模擬搶票者（各自一個 ME ID）
  const crowd = [];
  for (let i = 0; i < 30; i++) {
    const w = new ethers.Wallet(ethers.id(`fairticket-batch:${i}`), provider);
    const did = `did:me:sim:batch${i}`;
    crowd.push({ w, did });
    mockIdentities[w.address.toLowerCase()] = { did, kyc: true, hasMeId: true, label: "sim-buyer" };
    await send(clock + 1, () => deployer.sendTransaction({ to: w.address, value: ethers.parseEther("1") }));
  }
  // 第 0 批（開賣後 0–4 秒）：9 人搶 6 張搖滾區，另有人買一般區、看台區
  const o4 = (c, zone, qty) => ({ w: c.w, did: c.did, eventId: ev4, zone, qty, price: P4[zone] });
  await ordersInBlock(sale4 + 1, crowd.slice(0, 5).map((c) => o4(c, 0, 1)));
  await ordersInBlock(sale4 + 3, [
    ...crowd.slice(5, 9).map((c) => o4(c, 0, 1)),
    { w: acct("fanB"), did: DEMO_ACCOUNTS.fanB.did, eventId: ev4, zone: 1, qty: 2, price: P4[1] },
    ...crowd.slice(9, 18).map((c, i) => o4(c, 1, 1 + (i % 2))),
  ]);
  // 第 1 批（5–9 秒）：來晚了，搖滾區已被第 0 批買光 → 這些訂單會全額退款
  await ordersInBlock(sale4 + 6, [...crowd.slice(18, 21).map((c) => o4(c, 0, 1)), ...crowd.slice(21, 30).map((c, i) => o4(c, 2, 1 + (i % 3)))]);
  await send(sale4 + 12, () => ft.connect(deployer).settleBatch(ev4, 40)); // 進入第 2 批後開始結算
  await settleAll(ev4);
  // 搖滾區售完 → 同學 甲 加入搖滾區候補
  await send(clock + 2, async (t) => {
    const s = acct("extra1");
    const p = await makePass(s.address, DEMO_ACCOUNTS.extra1.did, ev4, t);
    return ft.connect(s).joinQueue(ev4, 0, p.nullifier, p.expiry, p.sig, { value: P4[0] });
  });
  const zones4 = await ft.getZones(ev4);
  console.log(`  活動 #4 完成：售出 ${zones4.map((z) => `${z.issued}/${z.supply}`).join("、")}`);
  meta[ev4] = {
    title: "冬季星光演唱會",
    category: "concert",
    // 活動相簿（示範照片，網站會改讀 web/public/posters 的本機副本）
    gallery: [
      "https://upload.wikimedia.org/wikipedia/commons/thumb/1/14/Rob_Bourdon_HQ.jpg/1280px-Rob_Bourdon_HQ.jpg",
      "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d1/Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg/1280px-Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg",
      "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4f/Kratzen_at_Puch_Open_Air_2024_02.jpg/1280px-Kratzen_at_Puch_Open_Air_2024_02.jpg",
    ],
    description: "三組獨立樂團聯合演出。分批搶購：開賣後每 5 秒一批，早一批一定優先，同一批公平隨機，搶票腳本快幾毫秒沒有用。搖滾 A 區已售完，可加入原價候補；搖滾 B 區還有票。",
    venue: "體育館", organizer_name: "學生會",
    seatmap_url: "/seatmaps/gym.svg",
    poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/14/Rob_Bourdon_HQ.jpg/1280px-Rob_Bourdon_HQ.jpg",
    sections: [
      { title: "演出陣容", text: "三組獨立樂團依序演出，每組約 40 分鐘，中場休息 15 分鐘。", images: [] },
      { title: "活動流程", text: "18:00 開放入場，18:30 第一組開唱，21:30 散場。入場請出示 FairTicket 入場碼。", images: [] },
    ],
    zones: [
      // 搖滾區、一般區是「粉絲挑區」（tier 相同的票區是同一個價位）；看台是「系統配區」（areas）
      { name: "A 區", tier: "搖滾區", color: "#ff5a1f" },
      { name: "左區", tier: "一般區", color: "#ffb347" },
      { name: "看台", color: "#f5c400", obstructed: true, note: "後排部分座位被音控台遮擋，可能看不到舞台右側", areas: [{ name: "左區", seats: 60 }, { name: "右區", seats: 60 }] },
      { name: "無障礙席", color: "#0f8a5f" },
      { name: "B 區", tier: "搖滾區", color: "#ff5a1f" },
      { name: "右區", tier: "一般區", color: "#ffb347" },
    ],
    notice: "每人限購 4 張。本場採「一人一張入場」：多買的票請在活動前分票給朋友（朋友也需要 ME ID）。票只能以原價轉讓或釋出到候補池。沒搶到的訂單會全額退款到「錢包」，可隨時提領。無障礙席需通過無障礙資格確認，每人可買本人＋1 位陪同。",
  };

  // ═════════════ 活動 #5：約 5 分鐘後開賣 ═════════════
  const now5 = clock + 60;
  const sale5 = now5 + 300;
  const ev5 = await createBatch(now5, {
    maxPerPerson: 2, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 5,
    regStart: sale5, regEnd: sale5 + 3 * 86400, startTime: evening(sale5 + 20 * 86400),
  }, [
    // 舞台前 A／B 粉絲挑區；廣場系統配區（左右各 10 張）
    { price: ethers.parseEther("0.02"), supply: 5 }, { price: ethers.parseEther("0.01"), supply: 20 }, { price: ethers.parseEther("0.02"), supply: 5 },
  ]);
  await send(now5 + 1, () => ft.connect(organizer).setGate(ev5, gate.address, true));
  meta[ev5] = {
    title: "跨年晚會",
    category: "other",
    gallery: [
      "https://upload.wikimedia.org/wikipedia/commons/thumb/1/17/Fireworks_lugano_2011-2.jpg/1280px-Fireworks_lugano_2011-2.jpg",
      "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d1/Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg/1280px-Lights_%282011-04-24_by_Ian_T._McFarland%29.jpg",
    ],
    description: "倒數迎接新年！約 5 分鐘後開賣。開賣後每 5 秒一批：準時按下的人一定比晚到的人先拿到票。",
    venue: "行政大樓前廣場", organizer_name: "學生會",
    seatmap_url: "/seatmaps/plaza.svg",
    poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/17/Fireworks_lugano_2011-2.jpg/1280px-Fireworks_lugano_2011-2.jpg",
    zones: [
      { name: "A 區", tier: "舞台前", color: "#ff5a1f" },
      { name: "廣場", color: "#ffb347", areas: [{ name: "左區", seats: 10 }, { name: "右區", seats: 10 }] },
      { name: "B 區", tier: "舞台前", color: "#ff5a1f" },
    ],
    notice: "每人限購 2 張，可分票給朋友。票只能以原價轉讓或釋出到候補池。",
  };

  // ═════════════ 活動 #6：多票區抽選（第一、第二志願），登記中 ═════════════
  const now6 = clock + 60;
  const seed6 = ethers.hexlify(ethers.randomBytes(32));
  const Z6 = [ethers.parseEther("0.02"), ethers.parseEther("0.01")];
  let ev6;
  await send(now6, async () => {
    const tx = await ft.connect(organizer).createEvent(
      { mode: 0, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 0,
        regStart: now6 + 5, regEnd: now6 + 86400, revealDeadline: now6 + 86400 + 3600, startTime: evening(now6 + 10 * 86400) },
      [{ price: Z6[0], supply: 3, accessible: false }, { price: Z6[1], supply: 5, accessible: false }],
      ethers.keccak256(seed6)
    );
    const rc = await tx.wait();
    ev6 = Number(rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "EventCreated").args.eventId);
    return tx;
  });
  await send(now6 + 1, () => ft.connect(organizer).setGate(ev6, gate.address, true));
  // 10 位模擬粉絲：多數想要舞池區（只有 3 張），有人填座位區當第二志願
  const prefs6 = [[0, 1], [0, 1], [0, 255], [0, 1], [1, 255], [0, 1], [1, 0], [0, 255], [0, 1], [1, 255]];
  for (const [i, [p1, p2]] of prefs6.entries()) {
    const c = crowd[i];
    await send(now6 + 10 + i, async (t) => {
      const p = await makePass(c.w.address, c.did, ev6, t);
      const value = p2 === 255 ? Z6[p1] : Z6[0];
      return ft.connect(c.w).registerZones(ev6, p1, p2, p.nullifier, p.expiry, p.sig, { value });
    });
  }
  meta[ev6] = {
    title: "畢業舞會", category: "other", description: "多票區抽選示範：舞池區 3 張、座位區 5 張（左區 3、右區 2，系統依序配位；沒有上傳座位圖，活動頁依票價自動畫示意圖）。登記時填第一、第二志願，開獎時依抽選順序配位，配到較便宜的座位區會退差額。",
    venue: "學生活動中心 2F 大禮堂", organizer_name: "畢聯會", poster_url: "https://upload.wikimedia.org/wikipedia/commons/thumb/b/b5/783_3_%28%2B_3%29_dancers_performing_on_stage_V-P.jpg/1280px-783_3_%28%2B_3%29_dancers_performing_on_stage_V-P.jpg",
    zones: [{ name: "舞池區", color: "#ff5a1f" }, { name: "座位區", color: "#ffb347", areas: [{ name: "左區", seats: 3 }, { name: "右區", seats: 2 }] }],
    notice: "每人 1 張。舞池區為站位，座位區為對號座位。",
  };
  seeds[ev6] = seed6;

  // ═════════════ 活動 #7：運動賽事，兩天後開賣（瀏覽活動頁的「運動」「即將開放」示範） ═════════════
  const now7 = clock + 60;
  const sale7 = now7 + 2 * 86400;
  const ev7 = await createBatch(now7, {
    maxPerPerson: 4, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 5,
    regStart: sale7, regEnd: sale7 + 5 * 86400, startTime: evening(sale7 + 9 * 86400),
  }, [
    // 場邊主隊側／客隊側粉絲挑區；看台系統配區（東、西各 40 張）
    { price: ethers.parseEther("0.015"), supply: 10 }, { price: ethers.parseEther("0.015"), supply: 10 }, { price: ethers.parseEther("0.005"), supply: 80 },
  ]);
  await send(now7 + 1, () => ft.connect(organizer).setGate(ev7, gate.address, true));
  meta[ev7] = {
    title: "系際籃球冠軍賽", category: "sports",
    description: "資管系對決電機系，年度系際盃最終戰。兩天後開賣，每 5 秒一批；場邊座位可以選主隊側或客隊側，看台由系統依序配位。",
    venue: "綜合體育館", organizer_name: "體育室",
    zones: [
      { name: "主隊側", tier: "場邊", color: "#ff5a1f" },
      { name: "客隊側", tier: "場邊", color: "#ff5a1f" },
      { name: "看台", color: "#ffb347", areas: [{ name: "東看台", seats: 40 }, { name: "西看台", seats: 40 }] },
    ],
    notice: "每人限購 4 張，可分票給朋友。比賽當天請提早 30 分鐘入場；場內禁止攜帶飲料以外的食物。",
  };

  // ═════════════ 活動 #8：講座，現在就能報名（瀏覽活動頁的「講座」示範） ═════════════
  const now8 = clock + 60;
  const ev8 = await createBatch(now8, {
    maxPerPerson: 1, royaltyBps: 0, transferLimit: 1, onePerHolder: true, batchSecs: 5,
    regStart: now8 + 5, regEnd: now8 + 6 * 86400, startTime: evening(now8 + 7 * 86400),
  }, [{ price: ethers.parseEther("0.005"), supply: 100 }]);
  await send(now8 + 1, () => ft.connect(organizer).setGate(ev8, gate.address, true));
  meta[ev8] = {
    title: "票務公平講座：黃牛怎麼搶票", category: "talk",
    description: "從搶票腳本、人頭帳號到二手加價，拆解黃牛的手法，以及實名制、鏈上抽選、原價轉讓各自擋得住哪一種。現場開放提問。",
    venue: "管理學院 B1 國際會議廳", organizer_name: "資管系學會",
    zones: [{ name: "自由座", color: "#0f8a5f" }],
    sections: [{ title: "活動流程", text: "19:00 入場\n19:10 講座\n20:30 Q&A", images: [] }],
    notice: "每人 1 張，入場以 FairTicket 入場碼驗票。",
  };

  // ═════════════ 活動 #9：候補示範（已售完，小安、小晴有票；小貝候補第 1 位、阿德第 2 位；小恩沒有票、也不在候補，留給現場按「加入候補」） ═════════════
  // demo 只要兩步：小安在票券管理頁「釋出到候補池」→ 換小貝看「我的票券」，票已經以原價配給他（TR-3、TR-4）
  const now9 = clock + 60;
  const ev9 = await createBatch(now9, {
    maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: true, batchSecs: 5,
    regStart: now9 + 5, regEnd: now9 + 6 * 86400, startTime: evening(now9 + 7 * 86400),
  }, [{ price: ethers.parseEther("0.01"), supply: 2 }]);
  await send(now9 + 1, () => ft.connect(organizer).setGate(ev9, gate.address, true));
  const fan = (name) => ({ w: acct(name), did: DEMO_ACCOUNTS[name].did, eventId: ev9, zone: 0, qty: 1, price: ethers.parseEther("0.01") });
  await ordersInBlock(now9 + 6, [fan("fanA"), fan("fanC")]); // 2 張票、2 筆訂單：兩人都買到，票區售完
  await send(now9 + 12, () => ft.connect(deployer).settleBatch(ev9, 40));
  await settleAll(ev9);
  for (const [k, name] of ["fanB", "fanD"].entries()) {
    await send(clock + 2 + k, async (t) => {
      const s = acct(name);
      const p = await makePass(s.address, DEMO_ACCOUNTS[name].did, ev9, t);
      return ft.connect(s).joinQueue(ev9, 0, p.nullifier, p.expiry, p.sig, { value: ethers.parseEther("0.01") });
    });
  }
  meta[ev9] = {
    title: "期末音樂會（候補示範）", category: "concert",
    description: "候補示範：票已售完，小安、小晴各有 1 張；小貝是候補第 1 位、阿德第 2 位，小恩還沒有票，可以自己加入候補。小安把票釋出到候補池，同一筆交易就會以原價配給小貝，沒有人能挑選或加價。",
    venue: "藝文中心演奏廳", organizer_name: "學生會",
    zones: [{ name: "全區", color: "#ff5a1f" }],
    notice: "每人限購 1 張。票只能原價轉讓；售完可以排原價候補，有人釋出時依順序配給。",
  };

  // ═════════════ 活動 #10：黃牛攻擊實驗室的靶場（/lab）：長時間販售、每人 1 張、可轉讓 1 次、票很多 ═════════════
  const now10 = clock + 60;
  const ev10 = await createBatch(now10, {
    maxPerPerson: 1, royaltyBps: 0, transferLimit: 1, onePerHolder: false, batchSecs: 5,
    regStart: now10 + 5, regEnd: now10 + 30 * 86400, startTime: evening(now10 + 31 * 86400),
  }, [{ price: ethers.parseEther("0.001"), supply: 500 }]);
  meta[ev10] = {
    title: "黃牛攻擊實驗室（演練專用場次）", category: "other",
    description: "給「黃牛攻擊實驗室」用的場次：每人限購 1 張、只能原價轉讓。到 /lab 用自己的帳號試試換錢包重買、偽造購票資格、加價轉賣、直接過戶，看合約怎麼擋。",
    venue: "線上", organizer_name: "FairTicket",
    zones: [{ name: "演練區", color: "#8a8f98" }],
    notice: "演練專用，不是真的活動。",
  };

  // 讓鏈上時間追上最後一筆交易
  await provider.send("evm_mine", []);

  // ── 輸出 ──
  const write = (name, obj) => fs.writeFileSync(path.join(DEPLOY_DIR, name), JSON.stringify(obj, null, 2));
  write("events-meta.localhost.json", meta);
  write("mock-identities.json", mockIdentities);
  write("sim-truth.localhost.json", { eventId: ev1.eventId, wallets: truth });
  for (const [id, seed] of Object.entries(seeds)) {
    write(`seed-event-${id}.localhost.json`, { app: "FairTicket", eventId: Number(id), seed, chainId: Number(chainId), contract: dep.address });
  }
  console.log("種子資料完成：deployments/events-meta、mock-identities、sim-truth、seed-event-*.json");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
