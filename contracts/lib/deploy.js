// FairTicket 由三個合約組成：主合約 FairTicket → 售票模組 FairTicketSales → 代付模組 FairTicketRelay
// （找不到的函式依序以 delegatecall 轉呼叫，全部共用主合約的儲存）。對外只有主合約一個地址，ABI 為三者合併。測試、部署、種子腳本都用這裡的工具，不要直接 getContractFactory("FairTicket")。

const sigOf = (item) => {
  if (item.type === "constructor" || item.type === "fallback" || item.type === "receive") return item.type;
  return `${item.type}:${item.name}(${(item.inputs || []).map((i) => i.type).join(",")})`;
};

/** 合併主合約與模組的 ABI：主合約的建構式與 fallback 為準，其餘依函式簽名去重 */
function mergeAbi(coreAbi, ...moduleAbis) {
  const seen = new Set(coreAbi.map(sigOf));
  const out = [...coreAbi];
  for (const abi of moduleAbis) {
    for (const item of abi) {
      if (item.type === "constructor") continue;
      const s = sigOf(item);
      if (!seen.has(s)) {
        seen.add(s);
        out.push(item);
      }
    }
  }
  return out;
}

async function mergedAbi(hre) {
  const [core, sales, relay] = await Promise.all(["FairTicket", "FairTicketSales", "FairTicketRelay"].map((n) => hre.artifacts.readArtifact(n)));
  return mergeAbi(core.abi, sales.abi, relay.abi);
}

/** 部署代付模組、售票模組與主合約，回傳以合併 ABI 連線的合約物件 */
async function deployFairTicket(hre, admin, passSignerAddress, deployer) {
  const { ethers } = hre;
  const from = deployer || (await ethers.getSigners())[0];
  const relay = await (await ethers.getContractFactory("FairTicketRelay", from)).deploy();
  await relay.waitForDeployment();
  const sales = await (await ethers.getContractFactory("FairTicketSales", from)).deploy(await relay.getAddress());
  await sales.waitForDeployment();
  const core = await (await ethers.getContractFactory("FairTicket", from)).deploy(admin, passSignerAddress, await sales.getAddress());
  await core.waitForDeployment();
  const abi = await mergedAbi(hre);
  const ft = new ethers.Contract(await core.getAddress(), abi, from);
  return { ft, core, sales, relay, abi, salesAddress: await sales.getAddress(), relayAddress: await relay.getAddress() };
}

/** 以合併 ABI 連到已部署的主合約 */
async function attachFairTicket(hre, address, runner) {
  const abi = await mergedAbi(hre);
  return new hre.ethers.Contract(address, abi, runner || (await hre.ethers.getSigners())[0]);
}

module.exports = { mergeAbi, mergedAbi, deployFairTicket, attachFairTicket };
