// Public deployment identity. Keep this independent of deployment overrides:
// a mistaken CONTRACT_ADDRESS or DEPLOY_DIR must not authorize mock issuance.
const DEMO_TESTNET_ADDRESS = "0x2ed16710584638158149904ba4d720471de8b814";

function validateIdentityMode(network, identityMode) {
  if (identityMode !== "mehub" && identityMode !== "mock") {
    throw new Error("IDENTITY_MODE 必須為 mehub 或 mock");
  }
  if (identityMode === "mock" && network !== "localhost" && network !== "metestnetdemo") {
    throw new Error("Mock 身分只允許用於 localhost 或 metestnetdemo");
  }
}

function validateIdentityTarget({ network, identityMode, contractAddress }, chainId) {
  if (identityMode !== "mock") return;
  if (network === "localhost" && chainId === 31337) return;
  if (network === "metestnetdemo" && chainId === 400 &&
      contractAddress?.toLowerCase() === DEMO_TESTNET_ADDRESS) return;
  throw new Error("Mock 身分的 RPC Chain ID 或 Demo 合約地址不符，拒絕啟動");
}

module.exports = { validateIdentityMode, validateIdentityTarget };
