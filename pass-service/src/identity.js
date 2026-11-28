// ME ID 查詢（規格書 12.2 第 2 步）。回傳 { hasMeId, kycVerified, did, kycLevel }，did 只在記憶體中使用，不寫入日誌或資料庫。
const { hexToMe } = require("./bech32");

/** 本機開發與 demo：讀 deployments/mock-identities.json */
function mockIdentity({ identities = {}, defaultKyc = true } = {}) {
  // 小號 → 主帳號：模擬「在 ME Pass 把另一個錢包綁成同一個 ME ID 的子帳戶」（黃牛攻擊實驗室用，只存在記憶體）
  const links = new Map();
  return {
    mode: "mock",
    link(alt, main) {
      links.set(alt.toLowerCase(), main.toLowerCase());
    },
    async lookup(address) {
      const key = links.get(address.toLowerCase()) || address.toLowerCase(); // 只綁一層：主帳號本身不會是小號
      const hit = identities[key];
      if (hit) return { hasMeId: !!hit.hasMeId, kycVerified: !!hit.kyc, did: hit.did, kycLevel: hit.kyc ? "KYC_LEVEL_TWO" : "KYC_LEVEL_ONE", accessible: !!hit.accessible };
      if (defaultKyc) return { hasMeId: true, kycVerified: true, did: `did:me:mock:${key}`, kycLevel: "KYC_LEVEL_TWO" };
      return { hasMeId: false, kycVerified: false, did: null, kycLevel: null };
    },
  };
}

// 鏈上 kycLevel 的順序（metaearth/kyc 模組的 DidKycLevel 列舉）
const KYC_LEVELS = ["KYC_LEVEL_NONE", "KYC_LEVEL_ONE", "KYC_LEVEL_TWO", "KYC_LEVEL_THREE", "KYC_LEVEL_FOUR", "KYC_LEVEL_FIVE"];

/** 等級是否達到門檻；未知的等級一律視為未達（寧可擋下也不誤放） */
function meetsKycLevel(level, minLevel) {
  const have = KYC_LEVELS.indexOf(level);
  const need = KYC_LEVELS.indexOf(minLevel);
  return have >= 0 && need >= 0 && have >= need;
}

// ME Hub 查無此子帳戶時回 HTTP 500 + 這段訊息（2026-11 實測）；其他錯誤代表服務異常
const NOT_FOUND = /failed to get DID by sub-account|DID not found/i;

/**
 * ME Hub：直接呼叫 ME Hub 的公開 REST 查詢（官方 SDK 的 identity.getMeIdBySubAccount 底層就是這支）。
 *   GET {rest}/metaearth/kyc/QuerySubAccountDidResponse?sub_account=me1…
 *   → { info: { did, address, status, regionId, kycLevel, sub_account } }
 *
 *   查不到時改查主帳戶：GET {rest}/metaearth/did/did?address=me1…（官方 SDK 的 identity.getMeIdByAddress）
 * - 子帳戶必須用 me1… 格式查詢；0x 位址直接查會得到和「查無此人」相同的錯誤，所以先轉換。
 * - KYC 門檻預設 KYC_LEVEL_TWO（測試網只出現 ONE、TWO 兩級；二級＝進階認證仍待官方確認，規格書 19.3）。
 * - 查無此人 → hasMeId=false；連不上或其他錯誤 → 丟出 CHAIN_UNAVAILABLE，不會被當成「沒有 ME ID」。
 */
function meHubIdentity({ restUrl, minLevel = "KYC_LEVEL_TWO", timeoutMs = 8000, fetchImpl = fetch, cacheSec = 60, now = () => Date.now() / 1000 } = {}) {
  if (!KYC_LEVELS.includes(minLevel)) throw new Error(`ME_KYC_MIN_LEVEL 不是有效等級：${minLevel}`);
  const cache = new Map(); // C-14：只在記憶體保留通過認證的結果，最多 5,000 筆
  const base = restUrl.replace(/\/$/, "");
  const unavailable = (msg) => Object.assign(new Error(msg), { code: "CHAIN_UNAVAILABLE" });

  async function query(pathAndQuery) {
    for (let attempt = 0; ; attempt++) {
      let res, text;
      try {
        res = await fetchImpl(`${base}${pathAndQuery}`, { signal: AbortSignal.timeout(timeoutMs) });
        text = await res.text();
      } catch (e) {
        if (attempt < 1) continue;
        throw unavailable(`ME Hub 無回應：${e.message}`);
      }
      if (res.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw unavailable("ME Hub 回應格式錯誤");
        }
      }
      if (NOT_FOUND.test(text)) return null;
      if (res.status >= 500 && attempt < 1) continue;
      throw unavailable(`ME Hub HTTP ${res.status}`);
    }
  }

  return {
    mode: "mehub",
    minLevel,
    async lookup(address) {
      const meAddr = address.startsWith("me1") ? address : hexToMe(address);
      const hit = cache.get(meAddr);
      if (cacheSec > 0 && hit && now() - hit.at < cacheSec) return { ...hit.result };
      cache.delete(meAddr);
      // 先當作 ETH 子帳戶查；查不到再當作 ME ID 主帳戶查。
      // ME Pass 的 ME ID 可能直接綁在這個 EVM 位址上（主帳戶本身就是 EVM 位址、沒有另外綁子帳戶，2026-11-10 測試網實測）
      const body =
        (await query(`/metaearth/kyc/QuerySubAccountDidResponse?sub_account=${meAddr}`)) ??
        (await query(`/metaearth/did/did?address=${meAddr}`));
      const info = body?.info;
      if (!info?.did) return { hasMeId: false, kycVerified: false, did: null, kycLevel: null };
      const active = info.status === "DID_STATUS_ACTIVE";
      const result = {
        hasMeId: true,
        kycVerified: active && meetsKycLevel(info.kycLevel, minLevel),
        did: `did:me:${info.did}`,
        kycLevel: info.kycLevel || null,
        active,
        // ME ID 目前沒有身心障礙證明的欄位；正式版需串接身障證明（衛福部）或主辦方人工審核
        accessible: false,
      };
      if (cacheSec > 0 && result.kycVerified) {
        if (cache.size >= 5000) cache.delete(cache.keys().next().value);
        cache.set(meAddr, { at: now(), result });
      }
      return { ...result };
    },
  };
}

module.exports = { mockIdentity, meHubIdentity, meetsKycLevel, KYC_LEVELS };
