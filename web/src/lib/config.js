// 留空時走 Vite 開發伺服器的轉發（/pass、/ai，見 vite.config.js）；正式部署時填後端的 HTTPS 網址
// 轉成絕對網址（ethers 的 FetchRequest 需要完整網址）
const abs = (u) => new URL(u, window.location.href).href.replace(/\/$/, "");
export const PASS_URL = abs(import.meta.env.VITE_PASS_SERVICE_URL || "/pass");
export const AI_URL = abs(import.meta.env.VITE_AI_SERVICE_URL || "/ai");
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
