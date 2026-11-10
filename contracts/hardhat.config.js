require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });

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
  },
  mocha: { timeout: 120000 },
};
