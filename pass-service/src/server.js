const { loadConfig } = require("./config");
const { createLogCache } = require("./logcache");
const { createApp } = require("./app");
const { createChain } = require("./chain");
const { createStore } = require("./store");
const { mockIdentity, meHubIdentity } = require("./identity");
const { validateIdentityMode, validateIdentityTarget } = require("./identity-policy");
const { createKeeper, keeperWallet } = require("./keeper");
const { createRelayer } = require("./relay");
const { NonceManager } = require("ethers");

async function main() {
  const cfg = loadConfig();
  validateIdentityMode(cfg.network, cfg.identityMode);
  for (const k of ["passSignerKey", "secretSalt", "contractAddress", "rpcUrl"]) {
    if (!cfg[k]) throw new Error(`缺少設定 ${k}：請檢查 .env 與 deployments/${cfg.network}.json`);
  }
  const chain = createChain(cfg);
  const chainId = await chain.chainId().catch(() => null);
  validateIdentityTarget(cfg, chainId);
  const identity = cfg.identityMode === "mock"
    ? mockIdentity({ identities: cfg.mockIdentities, defaultKyc: cfg.mockDefaultKyc })
    : meHubIdentity({ restUrl: cfg.meHubRestUrl, minLevel: cfg.kycMinLevel, cacheSec: cfg.meHubCacheSec });
  const store = createStore(cfg);

  // 平台錢包：分批搶購自動結算＋手續費代付（KEEPER_KEY；本機鏈預設 Hardhat 測試帳號 #19）
  const sponsorWallet = cfg.abi.length ? keeperWallet(process.env.KEEPER_KEY, chainId) : null;
  const sponsor = sponsorWallet ? new NonceManager(sponsorWallet.connect(chain.provider)) : null;
  const relayer = sponsor && process.env.RELAY !== "off" ? createRelayer({ signer: sponsor, contractAddress: cfg.contractAddress, abi: cfg.abi }) : null;
  const logCache = cfg.contractAddress && process.env.LOG_CACHE !== "0"
    ? createLogCache({ rpc: chain.rpc, address: cfg.contractAddress, fromBlock: cfg.deployBlock }) : null;
  const app = createApp({ cfg, identity, store, chain, relayer, sponsor, logCache });

  // 本機鏈專用：快轉時間、定時出塊（讓鏈上時間跟上真實時間，動態 QR code 的時間窗才準）
  if (chainId === 31337) {
    app.post("/v1/dev/time-travel", async (req, res) => {
      const seconds = Math.min(Math.max(Number(req.body?.seconds) || 0, 0), 30 * 86400);
      await chain.provider.send("evm_increaseTime", [seconds]);
      await chain.provider.send("evm_mine", []);
      const b = await chain.latestBlock();
      res.json({ ok: true, chainTime: b.timestamp, block: b.number });
    });
    app.post("/v1/dev/mine", async (req, res) => {
      const n = Math.min(Math.max(Number(req.body?.blocks) || 1, 1), 300);
      await chain.provider.send("hardhat_mine", ["0x" + n.toString(16)]);
      res.json({ ok: true, block: (await chain.latestBlock()).number });
    });
    if (process.env.DEV_HEARTBEAT !== "off") {
      setInterval(() => chain.provider.send("evm_mine", []).catch(() => {}), 5000).unref();
    }
    console.log("[dev] 本機鏈：已啟用 /v1/dev/time-travel、/v1/dev/mine 與每 5 秒出塊");
  }

  // 分批搶購自動結算（KEEPER=off 可關閉；測試網需設定有 MEC 的 KEEPER_KEY）
  if (process.env.KEEPER !== "off" && sponsor) {
    createKeeper({ provider: chain.provider, contractAddress: cfg.contractAddress, abi: cfg.abi, wallet: sponsorWallet, signer: sponsor }).start();
    console.log(`[keeper] 分批搶購自動結算與候補池配對已啟用（${sponsorWallet.address}）`);
  } else if (!sponsor) {
    console.log("[keeper] 未設定 KEEPER_KEY：分批搶購需由粉絲在網頁上按「立即配位」，也不提供手續費代付");
  }
  if (relayer) console.log(`[relay] 手續費代付已啟用（${sponsorWallet.address}）`);

  // 預設只聽本機：前端（含手機）都經由 vite 的 /pass 代理連進來，不需要對外開放。正式部署在反向代理後面時設 PASS_HOST=0.0.0.0
  app.listen(cfg.port, process.env.PASS_HOST || "127.0.0.1", () => {
    console.log(`FairTicket 身分驗證服務：http://localhost:${cfg.port}（網路 ${cfg.network}，身分模式 ${identity.mode}，儲存 ${store.kind}）`);
  });
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
