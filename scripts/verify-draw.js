// LT-8 公開驗證腳本：任何人輸入活動編號，即可用鏈上公開資料重算中籤名單並比對
// 用法：node scripts/verify-draw.js <eventId> [--network localhost|metestnet] [--rpc <url>]
const fs = require("fs");
const path = require("path");
const { Contract, JsonRpcProvider } = require("ethers");
const { computeRandomness, shuffle, allocate, NONE } = require("../contracts/lib/lottery");

const ROOT = path.join(__dirname, "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

// ME 測試網的 eth_getLogs 一次最多 10,000 個區塊，分段查詢
async function queryLogs(contract, filter, fromBlock, step = 9000) {
  const latest = await contract.runner.provider.getBlockNumber();
  const out = [];
  for (let s = Number(fromBlock) || 0; s <= latest; s += step) out.push(...(await contract.queryFilter(filter, s, Math.min(s + step - 1, latest))));
  return out;
}

async function main() {
  const eventId = Number(process.argv[2]);
  if (!eventId) throw new Error("用法：node scripts/verify-draw.js <eventId> [--network localhost] [--rpc url]");
  const network = arg("network", "localhost");
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", `${network}.json`), "utf8"));
  const abi = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "FairTicket.abi.json"), "utf8"));
  const rpc = arg("rpc", network === "localhost" ? "http://127.0.0.1:8545" : "http://118.175.0.249:8545");
  const provider = new JsonRpcProvider(rpc);
  const ft = new Contract(dep.address, abi, provider);

  const [info] = await ft.getEventInfo(eventId);
  if (Number(info.mode) !== 0) throw new Error("這是分批搶購活動，請到網頁的公開驗證頁重算每一批的配位");
  const supplies = (await ft.getZones(eventId)).map((z) => Number(z.supply));
  const supply = supplies.reduce((a, b) => a + b, 0);
  const revealed = await queryLogs(ft, ft.filters.SeedRevealed(eventId), dep.deployBlock);
  if (!revealed.length) return console.log("主辦方尚未公開種子，無法驗證。");
  const { seed } = revealed[0].args;

  // 1. 種子必須與建立活動時的承諾相符
  const { keccak256 } = require("ethers");
  const commitOk = keccak256(seed) === info.seedCommit;
  // 2. 區塊雜湊取自鏈上的開獎區塊
  const block = await provider.getBlock(Number(info.drawBlock));
  const R = computeRandomness(seed, block.hash);
  // 3. 依登記順序重算 Fisher–Yates
  const regs = await queryLogs(ft, ft.filters.Registered(eventId), dep.deployBlock);
  const original = regs.map((l) => ({ pos: Number(l.args.position), wallet: l.args.wallet, pref1: Number(l.args.pref1), pref2: Number(l.args.pref2) })).sort((a, b) => a.pos - b.pos);
  const order = shuffle(original, R);
  const expected = order.map((o) => o.wallet);
  // 4. 依志願配位（多票區：第一志願滿了改配第二志願）
  const alloc = allocate(order, supplies);
  const chainQ = await ft.getQueue(eventId, 0, 0, original.length);
  const orderOk = expected.length === chainQ.length && expected.every((w, i) => w === chainQ[i].wallet);
  const allocOk = alloc.every((a, i) => a === Number(chainQ[i].assigned));

  console.log(`活動 #${eventId}：${original.length} 位登記者，${supply} 張票`);
  console.log(`  種子          ${seed}`);
  console.log(`  開獎區塊      #${info.drawBlock}  ${block.hash}`);
  console.log(`  亂數 R        ${R}`);
  console.log(`  ${commitOk ? "✓" : "✗"} 種子與承諾相符`);
  console.log(`  ${R === info.randomness ? "✓" : "✗"} 亂數與鏈上記錄相符`);
  console.log(`  ${orderOk ? "✓" : "✗"} 重算順序與鏈上結果一致`);
  console.log(`  ${allocOk ? "✓" : "✗"} 志願配位與鏈上結果一致（${supplies.length} 個票區）`);
  console.log(`\n中籤名單（共 ${alloc.filter((a) => a !== NONE).length} 名）：`);
  expected.forEach((w, i) => alloc[i] !== NONE && console.log(`  ${String(i + 1).padStart(3)}. ${w}${supplies.length > 1 ? `  票區 ${alloc[i]}` : ""}`));
  process.exitCode = commitOk && orderOk && allocOk && R === info.randomness ? 0 : 1;
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
