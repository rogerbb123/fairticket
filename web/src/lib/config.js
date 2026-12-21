// 留空時走 Vite 開發伺服器的轉發（/pass、/ai，見 vite.config.js）；正式部署時填後端的 HTTPS 網址
// 轉成絕對網址（ethers 的 FetchRequest 需要完整網址）
const abs = (u) => new URL(u, window.location.href).href.replace(/\/$/, "");
// 方案 B：同一個網站有兩種模式，各自連到不同的後端與合約
//   體驗模式（預設）：模擬身分、瀏覽器自動建立體驗錢包並領測試幣，評審點開就能玩
//   真實模式：只認真的 ME ID（ME Pass 錢包），展示 ME Network 身分串接
// 只有設定了 VITE_DEMO_* 才會出現模式切換；本機開發只有一種
const REAL = { pass: import.meta.env.VITE_PASS_SERVICE_URL || "/pass", ai: import.meta.env.VITE_AI_SERVICE_URL || "/ai" };
const DEMO = { pass: import.meta.env.VITE_DEMO_PASS_SERVICE_URL || "", ai: import.meta.env.VITE_DEMO_AI_SERVICE_URL || "" };
export const HAS_MODES = !!(DEMO.pass && DEMO.ai);
const MODE_KEY = "fairticket.mode";
export function siteMode() {
  if (!HAS_MODES) return "single";
  try {
    return localStorage.getItem(MODE_KEY) === "real" ? "real" : "demo";
  } catch {
    return "demo";
  }
}
/** 切換模式：兩邊是不同的合約與帳號，切換後重新載入 */
export function setSiteMode(mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
    sessionStorage.removeItem("fairticket.account");
    localStorage.removeItem("fairticket.account");
  } catch {
    /* 無痕模式 */
  }
  window.location.reload();
}
const BACKEND = siteMode() === "demo" ? DEMO : REAL;
export const PASS_URL = abs(BACKEND.pass);
export const AI_URL = abs(BACKEND.ai);
export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || "";
export const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "";

/** 合約狀態（與 FairTicket.Status 對應） */
export const STATUS = ["Created", "Registering", "Closed", "Drawing", "Drawn", "Cancelled"];
export const STATUS_LABEL = {
  Created: "即將開放",
  Registering: "登記中",
  Closed: "等待開獎",
  Drawing: "開獎中",
  Drawn: "已開獎",
  Cancelled: "已取消",
};

/** 主辦方開放退票期的原因（合約 openRefundWindow 的 reasonCode） */
export const REFUND_REASONS = [
  { code: 1, label: "一般退票期" },
  { code: 2, label: "活動重大變更（場地、時間、演出內容）" },
  { code: 3, label: "視線或座位問題" },
  { code: 9, label: "其他" },
];

/** 主辦方取消可疑票券的原因代碼（AD-1） */
export const REVOKE_REASONS = [
  { code: 1, label: "疑似人頭集團（AI 標記，已人工審查）" },
  { code: 2, label: "發現私下加價轉賣的證據" },
  { code: 3, label: "持票人主動要求取消" },
  { code: 9, label: "其他（已記錄於主辦方內部）" },
];
