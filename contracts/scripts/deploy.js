// 部署 FairTicket（主合約＋售票模組＋代付模組），並把地址與合併後的 ABI 寫到 deployments/ 供其他模組使用
// 用法：npx hardhat run scripts/deploy.js --network localhost | metestnet
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { deployFairTicket } = require("../lib/deploy");

async function main() {
  const { ethers, network } = hre;
  const [deployer] = await ethers.getSigners();
  const signerKey = process.env.PASS_SIGNER_KEY;
  if (!signerKey) throw new Error("請在 .env 設定 PASS_SIGNER_KEY");
  const passSigner = new ethers.Wallet(signerKey).address;

  // 測試網的部署紀錄是大家共用的正式版：已經存在就不覆寫，避免誤跑部署讓網頁與服務改連新合約
  const record = path.join(__dirname, "..", "..", "deployments", `${network.name}.json`);
  if (network.config.chainId !== 31337 && fs.existsSync(record) && process.env.FORCE_DEPLOY !== "1") {
    throw new Error(`deployments/${network.name}.json 已存在（正式合約）。確定要換一份新合約，請加 FORCE_DEPLOY=1`);
  }

  console.log(`網路：${network.name}（chainId ${network.config.chainId}）`);
  console.log(`部署者：${deployer.address}`);
  console.log(`通行證簽章者：${passSigner}`);

  const { core, abi, salesAddress, relayAddress } = await deployFairTicket(hre, deployer.address, passSigner, deployer);
  const address = await core.getAddress();
  const receipt = await core.deploymentTransaction().wait();
  console.log(`代付模組 FairTicketRelay：${relayAddress}`);
  console.log(`售票模組 FairTicketSales：${salesAddress}`);
  console.log(`FairTicket 已部署：${address}（區塊 ${receipt.blockNumber}）`);

  const outDir = path.join(__dirname, "..", "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, `${network.name}.json`),
    JSON.stringify(
      {
        network: network.name, chainId: network.config.chainId, address, sales: salesAddress, relay: relayAddress, deployBlock: receipt.blockNumber, passSigner, admin: deployer.address,
        // 鏈下資料（Supabase）以這個代號區分不同次部署：本機鏈每次重開的合約地址都一樣，所以加上部署區塊雜湊
        deploymentId: `${network.config.chainId}:${address.toLowerCase()}:${receipt.blockHash.slice(2, 10)}`,
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(outDir, "FairTicket.abi.json"), JSON.stringify(abi, null, 2));
  console.log(`已寫入 deployments/${network.name}.json 與 deployments/FairTicket.abi.json`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
