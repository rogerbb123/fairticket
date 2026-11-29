const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

const ROOT = path.join(__dirname, "..", "..");
// 有 .env.<FT_NETWORK> 就先讀（先讀到的優先）：真實模式與體驗模式各自的簽章金鑰與鹽值放各自的檔案
const base = path.join(ROOT, ".env");
const net = process.env.FT_NETWORK || (fs.existsSync(base) ? dotenv.parse(fs.readFileSync(base)).FT_NETWORK : "");
if (net) dotenv.config({ path: path.join(ROOT, `.env.${net}`), quiet: true });
dotenv.config({ path: base, quiet: true });
const DEPLOY_DIR = process.env.DEPLOY_DIR || path.join(ROOT, "deployments");
const NETWORK = process.env.FT_NETWORK || "localhost";

function readJson(file, fallback) {
  const p = path.join(DEPLOY_DIR, file);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fallback;
}

function loadConfig() {
  const deployment = readJson(`${NETWORK}.json`, null);
  const identityMode = process.env.IDENTITY_MODE || (NETWORK === "localhost" ? "mock" : "mehub");
  return {
    network: NETWORK,
    port: Number(process.env.PASS_SERVICE_PORT || 8787),
    rpcUrl: NETWORK === "localhost" ? process.env.ME_EVM_RPC_URL_LOCAL || "http://127.0.0.1:8545" : process.env.ME_EVM_RPC_URL,
    contractAddress: process.env.CONTRACT_ADDRESS || deployment?.address,
    // Supabase 的活動資訊依部署區分（舊的 deployments 檔沒有 deploymentId：用網路＋合約地址）
    deploymentId: process.env.DEPLOYMENT_ID || deployment?.deploymentId || `${NETWORK}:${String(process.env.CONTRACT_ADDRESS || deployment?.address || "").toLowerCase()}`,
    // C-11、C-13、C-14：0 分別關閉限流、保留額度與身分快取。
    rpcRatePerMin: Number(process.env.RPC_RATE_PER_MIN ?? 600),
    platformReserveMec: process.env.PLATFORM_RESERVE_MEC || "0",
    meHubCacheSec: Number(process.env.ME_HUB_CACHE_SEC ?? 60),
    // C-15：部署紀錄的模組地址，舊部署可能沒有。
    modules: { sales: deployment?.sales ?? null, relay: deployment?.relay ?? null },
    deployBlock: Number(process.env.DEPLOY_BLOCK || deployment?.deployBlock || 0),
    passSignerKey: process.env.PASS_SIGNER_KEY,
    secretSalt: process.env.SECRET_SALT,
    meHubRestUrl: process.env.ME_HUB_REST_URL || "https://beta-hub-1317.explorer-testnet.me",
    kycMinLevel: process.env.ME_KYC_MIN_LEVEL || "KYC_LEVEL_TWO",
    identityMode,
    // 區塊瀏覽器（交易連結用）；本機鏈沒有
    // .env 裡「EXPLORER_URL=」留空是空字串，要用 || 才會套用預設值（?? 只認 undefined）
    explorerUrl: process.env.EXPLORER_URL || (NETWORK.startsWith("metestnet") ? "https://www.explorer-testnet.me" : ""),
    // 體驗模式（模擬身分）專用工具：紅隊演練。真實模式（mehub）一律關閉
    demoTools: identityMode === "mock" && (NETWORK === "localhost" || process.env.DEMO_TOOLS === "on"),
    // 紅隊演練的人頭名單（開獎後自動領票用；不含私鑰），服務重開後繼續處理
    sybilCrewFile: path.join(DEPLOY_DIR, `sybil-crews.${NETWORK}.json`),
    // 體驗模式自動發測試幣給新的體驗錢包（MEC，例如 0.05）；未設定＝不發
    faucetMec: identityMode === "mock" && NETWORK !== "localhost" ? process.env.FAUCET_MEC || "" : "",
    // mock 模式下，不在名單上的地址是否視為已 KYC 的獨立真人（方便用 MetaMask 測試）
    mockDefaultKyc: (process.env.MOCK_DEFAULT_KYC || "true") === "true",
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SECRET_KEY,
    corsOrigins: (process.env.CORS_ORIGINS || "http://localhost:5173").split(","),
    // 部署在反向代理（Render、Railway…）後面時設定，例如 1＝信任一層代理；沒設定時限流看到的來源 IP 全是代理的 IP
    trustProxy: /^\d+$/.test(process.env.TRUST_PROXY || "") ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY || false,
    abi: readJson("FairTicket.abi.json", []),
    mockIdentities: readJson("mock-identities.json", {}),
    seedMeta: readJson(`events-meta.${NETWORK}.json`, {}),
    demoAccounts: NETWORK === "localhost" ? loadDemoAccounts() : null,
  };
}

/** 本機鏈的 demo 帳號名單（只含索引與標籤，私鑰由前端從 Hardhat 公開助記詞推導） */
function loadDemoAccounts() {
  try {
    const { DEMO_ACCOUNTS } = require(path.join(ROOT, "contracts", "lib", "demo-accounts.js"));
    return Object.entries(DEMO_ACCOUNTS).map(([key, a]) => ({ key, index: a.index, role: a.role, label: a.label }));
  } catch {
    return null;
  }
}

module.exports = { loadConfig, ROOT, DEPLOY_DIR };
