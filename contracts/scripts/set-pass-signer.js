// 更換合約認可的通行證簽章者（setPassSigner，限管理者）。換完後只有新簽章金鑰簽的通行證有效，舊的立即失效。
// 用法：NEW_PASS_SIGNER=<新簽章者地址> npx hardhat run scripts/set-pass-signer.js --network metestnet | metestnetdemo
// 只需要新簽章者的「地址」；送交易的是 .env 的 DEPLOYER_KEY（必須是合約管理者）。成功後更新 deployments/<網路>.json 的 passSigner。
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { attachFairTicket } = require("../lib/deploy");

async function main() {
  const { ethers, network } = hre;
  const next = process.env.NEW_PASS_SIGNER;
  if (!next || !ethers.isAddress(next)) throw new Error("請用 NEW_PASS_SIGNER=<地址> 指定新的通行證簽章者（地址，不是私鑰）");
  const record = path.join(__dirname, "..", "..", "deployments", `${network.name}.json`);
  if (!fs.existsSync(record)) throw new Error(`找不到 deployments/${network.name}.json`);
  const d = JSON.parse(fs.readFileSync(record, "utf8"));
  const [admin] = await ethers.getSigners();
  const ft = await attachFairTicket(hre, d.address, admin);

  const current = await ft.passSigner();
  console.log(`網路：${network.name}，合約 ${d.address}`);
  console.log(`目前簽章者：${current}`);
  console.log(`新的簽章者：${ethers.getAddress(next)}`);
  if (current.toLowerCase() === next.toLowerCase()) return console.log("已經是這個地址，不用換");
  if (!(await ft.hasRole(ethers.ZeroHash, admin.address))) throw new Error(`DEPLOYER_KEY 的地址 ${admin.address} 不是這份合約的管理者（紀錄上是 ${d.admin}）`);

  const tx = await ft.setPassSigner(next);
  const rc = await tx.wait();
  const now = await ft.passSigner();
  if (now.toLowerCase() !== next.toLowerCase()) throw new Error(`交易成功但鏈上簽章者是 ${now}，請檢查`);
  d.passSigner = ethers.getAddress(next);
  fs.writeFileSync(record, JSON.stringify(d, null, 2));
  console.log(`已更換：交易 ${tx.hash}（區塊 ${rc.blockNumber}），已更新 deployments/${network.name}.json`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exitCode = 1;
});
