// 體驗模式（ME 測試網、模擬身分）的示範活動：照真實時間建立，不快轉、不需要模擬用戶。
// 評審打開體驗模式就有活動可以登記與搶購；AI 偵測請用風險頁的「紅隊演練」現場示範（只有活動主辦方看得到分數）。
//   #A 校園演唱會：抽選，登記到 Demo Day 之後
//   #B 冬季星光演唱會：分批搶購、四個票區（含無障礙席），立即開賣
// 用法：npm --prefix contracts run seed:testnet-demo（只限 metestnetdemo；已經建立過就不再建立，除非 SEED_FORCE=1）
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { attachFairTicket } = require("../lib/deploy");

const DEPLOY_DIR = path.join(__dirname, "..", "..", "deployments");
const META = path.join(DEPLOY_DIR, "events-meta.metestnetdemo.json");
const taipei = (y, m, d, h = 0) => Date.UTC(y, m - 1, d, h - 8) / 1000;

async function main() {
  const { ethers, network } = hre;
  if (network.name !== "metestnetdemo" || network.config.chainId !== 400) throw new Error("只能在體驗模式的測試網合約執行");
  if (fs.existsSync(META) && process.env.SEED_FORCE !== "1") throw new Error("已經建立過示範活動（deployments/events-meta.metestnetdemo.json）；要再建一次請設 SEED_FORCE=1");
  const dep = JSON.parse(fs.readFileSync(path.join(DEPLOY_DIR, "metestnetdemo.json"), "utf8"));
  const [organizer] = await ethers.getSigners();
  const ft = await attachFairTicket(hre, dep.address, organizer);
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  const regEnd = taipei(2026, 12, 26), startTime = taipei(2026, 12, 31, 19);
  if (regEnd <= now + 86400) throw new Error("登記截止已過，請修改日期");
  const created = async (tx) => {
    const rc = await tx.wait();
    return Number(rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "EventCreated").args.eventId);
  };
  const meta = fs.existsSync(META) ? JSON.parse(fs.readFileSync(META, "utf8")) : {};

  // 抽選：種子只存在本機（seed-event-*.json 不進版本控制），開獎時主辦方上傳
  const seed = ethers.hexlify(ethers.randomBytes(32));
  const a = await created(await ft.createEvent(
    { mode: 0, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 0,
      regStart: now + 60, regEnd, revealDeadline: regEnd + 3 * 86400, startTime },
    [{ price: ethers.parseEther("0.005"), supply: 50, accessible: false }], ethers.keccak256(seed)));
  const seedFile = path.join(DEPLOY_DIR, `seed-event-${a}.metestnetdemo.json`);
  fs.writeFileSync(seedFile, JSON.stringify({ app: "FairTicket", eventId: a, seed, chainId: 400, contract: dep.address }, null, 2), { mode: 0o600 });
  meta[a] = {
    title: "校園演唱會（體驗）",
    description: "抽選示範：登記期間任何時候登記機會都一樣，不用搶。一個真人一張票、只能原價轉讓。開獎用登記截止後才產生的區塊亂數，任何人都能在公開驗證頁重算。",
    venue: "體育館", organizer_name: "FairTicket 示範", poster_url: "",
    zones: [{ name: "全區", color: "#2d3bf0" }],
    notice: "體驗模式使用模擬身分與測試幣，不會花到真的錢。每人 1 張，票只能以原價轉讓或釋出到候補池。",
  };

  // 分批搶購：測試網約 5 秒一個區塊，每批 15 秒（README 建議 10～15 秒）
  const b = await created(await ft.createEvent(
    { mode: 1, maxPerPerson: 4, royaltyBps: 500, transferLimit: 1, onePerHolder: true, batchSecs: 15,
      regStart: now + 60, regEnd, revealDeadline: 0, startTime },
    [
      { price: ethers.parseEther("0.01"), supply: 20, accessible: false },
      { price: ethers.parseEther("0.005"), supply: 100, accessible: false },
      { price: ethers.parseEther("0.003"), supply: 100, accessible: false },
      { price: ethers.parseEther("0.003"), supply: 4, accessible: true },
    ], ethers.ZeroHash));
  meta[b] = {
    title: "冬季星光演唱會（體驗）",
    description: "分批搶購示範：每 15 秒一批，早一批一定優先，同一批公平隨機，搶票腳本快幾毫秒沒有用。",
    venue: "體育館", organizer_name: "FairTicket 示範", poster_url: "",
    zones: [
      { name: "搖滾區", color: "#ff3d8b" },
      { name: "一般區", color: "#2d3bf0" },
      { name: "看台區", color: "#f5c400", obstructed: true, note: "後排部分座位被音控台遮擋，可能看不到舞台右側" },
      { name: "無障礙席", color: "#0f8a5f" },
    ],
    notice: "體驗模式使用模擬身分與測試幣。每人限購 4 張，本場採「一人一張入場」：多買的票請在活動前分票給朋友。沒搶到的訂單會全額退款。",
  };

  fs.writeFileSync(META, JSON.stringify(meta, null, 2) + "\n");
  console.log(`已建立活動 #${a}（抽選）、#${b}（分批搶購），登記到 2026-12-26；活動資訊寫入 deployments/events-meta.metestnetdemo.json`);
  console.log(`抽選種子存在 ${path.relative(path.join(DEPLOY_DIR, ".."), seedFile)}（不可提交或分享，開獎時要用）`);
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
