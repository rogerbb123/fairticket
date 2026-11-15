require("@nomicfoundation/hardhat-toolbox");
if (process.env.FT_SKIP_DOTENV !== "1") {
  // 有 .env.<網路> 就先讀（先讀到的優先）：兩個測試網模式各自的簽章金鑰與鹽值放各自的檔案，不會部署錯
  const root = require("path").join(__dirname, "..");
  const i = process.argv.indexOf("--network");
  const net = process.env.HARDHAT_NETWORK || (i > 0 && process.argv[i + 1]);
  if (net) require("dotenv").config({ path: require("path").join(root, `.env.${net}`), quiet: true });
  require("dotenv").config({ path: require("path").join(root, ".env") });
}

const { ME_EVM_RPC_URL, ME_EVM_CHAIN_ID, DEPLOYER_KEY } = process.env;

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      evmVersion: "paris", // ME Network SDK 範例的設定（第 16.1 節）
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
  },
  networks: {
    hardhat: { chainId: 31337 },
    localhost: { url: "http://127.0.0.1:8545", chainId: 31337 },
    metestnet: {
      url: ME_EVM_RPC_URL || "http://118.175.0.249:8545",
      chainId: Number(ME_EVM_CHAIN_ID || 400),
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
    // 同一條 ME 測試網，另一份合約給「體驗模式」（模擬身分）用；部署結果寫到 deployments/metestnetdemo.json，
    // 與真實模式（metestnet，只認真的 ME ID）完全分開，體驗用的模擬身分無法在真實活動登記
    metestnetdemo: {
      url: ME_EVM_RPC_URL || "http://118.175.0.249:8545",
      chainId: Number(ME_EVM_CHAIN_ID || 400),
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
  },
  mocha: { timeout: 120000 },
};
