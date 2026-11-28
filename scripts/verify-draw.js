// node scripts/verify-draw.js <eventId> [--network <deployment>] [--rpc <url>]
const fs = require("node:fs");
const path = require("node:path");
const { Contract, FetchRequest, JsonRpcProvider } = require("ethers");
// ME 測試網的 HTTPS 閘道會擋沒有 User-Agent 的請求（403），ethers 在 Node 預設不帶（2026-11-28 實測）
const rpcReq = (url) => { const r = new FetchRequest(url); r.setHeader("user-agent", "FairTicket"); return r; };

const ROOT = path.join(__dirname, "..");

async function runVerification(input, log = console.log) {
  const { verifyDraw } = await import("../web/src/lib/drawVerification.js");
  const result = await verifyDraw(input);
  log(result.message);
  if (result.status === "unrevealed" || result.status === "drawing") return 2;
  if (result.status !== "verified") return 1;

  const { NONE } = require("../contracts/lib/lottery");
  log(`活動 #${input.eventId}：${result.order.length} 位原始登記者、${result.winners} 位中籤、${result.waitlist} 位候補`);
  log(`種子：${result.seed}`);
  log(`開獎區塊 #${result.drawBlock}：${result.chainBlockHash}`);
  log(`亂數：${result.randomness}`);
  for (const [index, entry] of result.order.entries()) {
    const zone = result.alloc[index];
    if (zone !== NONE) log(`${index + 1}. ${entry.wallet} 票區 ${zone}`);
  }
  return 0;
}

async function main() {
  const eventId = process.argv[2];
  if (!/^[1-9]\d*$/.test(eventId ?? "")) {
    throw new Error("用法：node scripts/verify-draw.js <eventId> [--network <deployment>] [--rpc <url>]");
  }
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name, 3);
    if (i === -1) return fallback;
    const value = process.argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`缺少 ${name} 的參數`);
    return value;
  };
  const network = arg("--network", "localhost");
  if (!/^[\w-]+$/.test(network)) throw new Error("無效的部署名稱。");
  const deployments = path.join(ROOT, "deployments");
  const deployment = JSON.parse(fs.readFileSync(path.join(deployments, `${network}.json`), "utf8"));
  const abi = JSON.parse(fs.readFileSync(path.join(deployments, "FairTicket.abi.json"), "utf8"));
  const rpc = arg("--rpc", network === "localhost" ? "http://127.0.0.1:8545" : "https://beta-hub-8545.explorer-testnet.me");
  const provider = new JsonRpcProvider(rpcReq(rpc));
  try {
    const contract = new Contract(deployment.address, abi, provider);
    process.exitCode = await runVerification({
      contract, provider, eventId, fromBlock: deployment.deployBlock, chainId: deployment.chainId,
    });
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { runVerification };
