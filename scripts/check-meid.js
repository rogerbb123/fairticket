// 查詢一個錢包在 ME 測試網上綁定的 ME ID 與 KYC 等級（規格書 19.3：確認進階認證對應哪個等級）
// 用法：npm run check-meid -- <0x… 或 me1… 錢包地址>
//   隊員可在 ME Pass 完成進階認證前後各查一次，看 kycLevel 是否從 ONE 變成 TWO。
const path = require("path");
require(path.join(__dirname, "..", "pass-service", "node_modules", "dotenv")).config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const { hexToMe, meToHex } = require("../pass-service/src/bech32");
const { meHubIdentity } = require("../pass-service/src/identity");

(async () => {
  const addr = (process.argv[2] || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr) && !/^me1[0-9a-z]{38}$/.test(addr)) {
    console.error("用法：npm run check-meid -- <0x… 或 me1… 錢包地址>（請填 ME Pass 裡的 ETH 子帳戶地址）");
    process.exit(2);
  }
  const restUrl = process.env.ME_HUB_REST_URL || "https://beta-hub-1317.explorer-testnet.me";
  const minLevel = process.env.ME_KYC_MIN_LEVEL || "KYC_LEVEL_TWO";
  const me = addr.startsWith("me1") ? addr : hexToMe(addr);
  console.log(`ME Hub：${restUrl}`);
  console.log(`查詢位址：${me}（${addr.startsWith("me1") ? meToHex(addr) : addr}）`);
  try {
    const id = await meHubIdentity({ restUrl, minLevel }).lookup(me);
    if (!id.hasMeId) {
      console.log("✗ 這個位址沒有綁定 ME ID。請在 ME Pass 建立 ME ID，並確認填的是 ETH 子帳戶地址。");
      process.exit(1);
    }
    // 只顯示在自己終端機，不寫入任何檔案或日誌
    console.log(`ME ID：${id.did.replace("did:me:", "")}`);
    console.log(`狀態：${id.active ? "啟用中" : "未啟用"}`);
    console.log(`KYC 等級：${id.kycLevel}`);
    console.log(id.kycVerified ? `✓ 達到登記門檻（${minLevel}），可以取得通行證` : `✗ 未達登記門檻（需要 ${minLevel}）`);
  } catch (e) {
    console.error(`查詢失敗：${e.message}（ME Hub 可能暫時無法連線）`);
    process.exit(3);
  }
})();
