require("@nomicfoundation/hardhat-toolbox");
if (process.env.FT_SKIP_DOTENV !== "1") {
  // 有 .env.<網路> 就先讀（先讀到的優先）：兩個測試網模式各自的簽章金鑰與鹽值放各自的檔案，不會部署錯
  const root = require("path").join(__dirname, "..");
  const i = process.argv.indexOf("--network");
  const net = process.env.HARDHAT_NETWORK || (i > 0 && process.argv[i + 1]);
  if (net) require("dotenv").config({ path: require("path").join(root, `.env.${net}`), quiet: true });
  require("dotenv").config({ path: require("path").join(root, ".env") });
}

// 只把 *.test.js 當測試檔：不帶參數的 hardhat test 會載入 test/ 底下所有 .js，連共用工具 helpers.js、wp1-helpers.js 也算進去。
// Windows 上同一個工具模組因此被載入兩次，夾具錯亂，出現 102 項假失敗（2026-11-24 紅隊總表）。
const { subtask } = require("hardhat/config");
const { TASK_TEST_GET_TEST_FILES } = require("hardhat/builtin-tasks/task-names");
subtask(TASK_TEST_GET_TEST_FILES).setAction(async (args, hre, runSuper) => (await runSuper(args)).filter((f) => /\.test\.js$/.test(f)));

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
    localhost: { url: process.env.ME_EVM_RPC_URL_LOCAL || "http://127.0.0.1:8545", chainId: 31337 }, // 預設 8545；同時跑第二套本機 demo 時可覆寫
    metestnet: {
      url: ME_EVM_RPC_URL || "https://beta-hub-8545.explorer-testnet.me",
      chainId: Number(ME_EVM_CHAIN_ID || 400),
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
    // 同一條 ME 測試網，另一份合約給「體驗模式」（模擬身分）用；部署結果寫到 deployments/metestnetdemo.json，
    // 與真實模式（metestnet，只認真的 ME ID）完全分開，體驗用的模擬身分無法在真實活動登記
    metestnetdemo: {
      url: ME_EVM_RPC_URL || "https://beta-hub-8545.explorer-testnet.me",
      chainId: Number(ME_EVM_CHAIN_ID || 400),
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
  },
  mocha: { timeout: 120000 },
};
