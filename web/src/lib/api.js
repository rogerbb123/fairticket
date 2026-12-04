import { isAddress, keccak256, toUtf8Bytes } from "ethers";
import { AI_URL, PASS_URL } from "./config";
import { PASS_AUTH_TTL, passAuthMessage } from "./signing";

export class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

async function request(base, path, { method = "GET", body, headers = {}, cache, timeout } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      // AI 服務的重新分析、說明、貼文比對會呼叫模型，可能要一兩分鐘；其他 API 15 秒逾時
      signal: AbortSignal.timeout(timeout ?? (base === AI_URL ? 120_000 : 15_000)),
      cache,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e.name === "TimeoutError" || e.name === "AbortError") throw new ApiError("TIMEOUT", "連線逾時，請稍後再試", 0);
    throw new ApiError("NETWORK", "連不上服務，請確認網路後再試", 0);
  }
  const data = await res.json().catch((e) => {
    if (e.name === "TimeoutError" || e.name === "AbortError") throw new ApiError("TIMEOUT", "連線逾時，請稍後再試", 0);
    throw new ApiError("INVALID_RESPONSE", "服務回應格式不正確，請稍後再試", res.status);
  });
  if (!data || typeof data !== "object") throw new ApiError("INVALID_RESPONSE", "服務回應格式不正確，請稍後再試", res.status);
  if (!res.ok) {
    const err = data.error || data.detail || {};
    const ex = new ApiError(err.code || "ERROR", err.message || "發生錯誤，請稍後再試", res.status);
    ex.detail = err.detail;
    throw ex;
  }
  return data;
}

// ── 身分驗證服務 ──
export const getConfig = () => request(PASS_URL, "/v1/config", { cache: "no-store" });
export const getHealth = () => request(PASS_URL, "/v1/health");
export const getAiHealth = () => request(AI_URL, "/v1/health");
export const requestFaucet = (address) => request(PASS_URL, "/v1/demo/faucet", { method: "POST", body: { address }, timeout: 60_000 }); // 會等轉帳確認
/** 紅隊演練的進度：{ drill: null | { tactic, state, count, won, done, failed, … } } */
export const getSybilDrill = (eventId) => request(PASS_URL, `/v1/demo/sybils/${eventId}`);
/** 紅隊演練：依手法現場建立人頭錢包並登記（只在體驗模式／本機開放） */
export async function runSybilDrill(signer, eventId, count, tactic) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signer.signMessage(`FairTicket 紅隊演練
活動:${eventId}
時間:${ts}`);
  return request(PASS_URL, `/v1/demo/sybils/${eventId}`, {
    method: "POST", body: { count, tactic }, timeout: 120_000, // 現場建立一批人頭並登記，要等多筆交易
    headers: { "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig },
  });
}
/** 黃牛攻擊實驗室：主帳號與小號都簽這段文字（pass-service/src/app.js 的 linkMessage 相同） */
export const linkMessage = (alt, ts) => `FairTicket 綁定小號\n小號:${alt}\n時間:${ts}`;
/** 把小號綁到主帳號的 ME ID（只在體驗模式開放，模擬在 ME Pass 綁子帳戶） */
export async function linkAltWallet(mainSigner, altWallet) {
  const ts = Math.floor(Date.now() / 1000);
  const msg = linkMessage(altWallet.address, ts);
  const [sig, altSig] = await Promise.all([mainSigner.signMessage(msg), altWallet.signMessage(msg)]);
  return request(PASS_URL, "/v1/demo/link", {
    method: "POST", body: { alt: altWallet.address, altSig },
    headers: { "x-ft-address": await mainSigner.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig },
  });
}
// 申請通行證的本人證明：錢包簽一次，30 分鐘內重複使用（存在這個分頁）
async function passAuth(signer, address, { deploymentId, contract }, fresh) {
  const key = "fairticket.passauth.v2." + JSON.stringify([address.toLowerCase(), deploymentId, contract.toLowerCase()]);
  const now = Math.floor(Date.now() / 1000);
  if (!fresh) {
    try {
      const a = JSON.parse(sessionStorage.getItem(key) || "null");
      if (Number.isSafeInteger(a?.until) && typeof a.sig === "string" && a.until - 120 > now) return a;
    } catch {
      /* 讀不到就重新簽 */
    }
  }
  const until = now + PASS_AUTH_TTL;
  const a = { until, sig: await signer.signMessage(passAuthMessage(address, until, deploymentId, contract)) };
  try {
    sessionStorage.setItem(key, JSON.stringify(a));
  } catch {
    /* 無痕模式：下次再簽 */
  }
  return a;
}

function requirePassConfig(cfg) {
  if (typeof cfg?.deploymentId !== "string" || !cfg.deploymentId.trim() || !isAddress(cfg.contract || "")) {
    throw new ApiError("PASS_CONFIG_INVALID", "無法確認通行證服務的部署設定，請稍後再試", 502);
  }
  return cfg;
}

/** 通行證；access=true 時申請無障礙資格通行證（購買無障礙席）。需要錢包簽章證明是本人申請。 */
export async function requestPass(signer, eventId, { config, access = false } = {}) {
  const cfg = requirePassConfig(config);
  const address = await signer.getAddress();
  const send = async (fresh) => {
    return request(PASS_URL, "/v1/pass", {
      method: "POST",
      body: { address, eventId: Number(eventId), ...(access ? { access: true } : {}), auth: await passAuth(signer, address, cfg, fresh) },
    });
  };
  try {
    return await send(false);
  } catch (e) {
    if (e.code !== "AUTH_INVALID") throw e;
    // 服務可能已切換部署。畫面與交易仍使用原設定，請重新載入後再簽章。
    const current = requirePassConfig(await getConfig());
    if (current.deploymentId !== cfg.deploymentId || current.contract.toLowerCase() !== cfg.contract.toLowerCase()) {
      throw new ApiError("PASS_CONFIG_CHANGED", "通行證服務的部署已變更，請重新整理頁面後再試", 409);
    }
    return send(true);
  }
}
export const listEventMeta = () => request(PASS_URL, "/v1/events").then((r) => r.events || []);
export const getEventMeta = (eventId) => request(PASS_URL, `/v1/events/${eventId}`).catch(() => null);
export const devTimeTravel = (seconds) => request(PASS_URL, "/v1/dev/time-travel", { method: "POST", body: { seconds } });
export const devMine = (blocks) => request(PASS_URL, "/v1/dev/mine", { method: "POST", body: { blocks } });

export function metaMessage(eventId, ts, meta) {
  return `FairTicket 活動資訊\n活動:${eventId}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(JSON.stringify(meta)))}`;
}

export async function putEventMeta(signer, eventId, meta) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signer.signMessage(metaMessage(eventId, ts, meta));
  return request(PASS_URL, `/v1/events/${eventId}`, {
    method: "PUT",
    body: { meta },
    headers: { "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig },
  });
}

// ── 活動圖片（海報、座位圖、介紹用圖）：主辦方簽「活動＋時間＋檔案雜湊」，服務驗簽後存進 Supabase Storage ──
export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const imageMessage = (eventId, ts, hash) => `FairTicket 上傳圖片\n活動:${eventId}\n時間:${ts}\n檔案:${hash}`;

/** 上傳一張圖片，回傳網址（https，或記憶體模式的 /v1/images/…） */
export async function uploadEventImage(signer, eventId, file) {
  if (!IMAGE_TYPES.includes(file.type)) throw new ApiError("IMAGE_INVALID", "圖片格式不支援，請用 JPG、PNG 或 WebP", 400);
  if (file.size > IMAGE_MAX_BYTES) throw new ApiError("IMAGE_TOO_LARGE", "圖片太大，請小於 5MB", 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signer.signMessage(imageMessage(eventId, ts, keccak256(bytes)));
  let res;
  try {
    res = await fetch(`${PASS_URL}/v1/events/${eventId}/images`, {
      method: "POST",
      headers: { "content-type": file.type, "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig },
      body: bytes,
    });
  } catch {
    throw new ApiError("NETWORK", "連不上服務，請確認網路後再試", 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error?.code || "ERROR", data.error?.message || (res.status === 413 ? "圖片太大，請小於 5MB" : "圖片上傳失敗"), res.status);
  return data.url;
}

/** 圖片網址要怎麼載入：記憶體模式的相對路徑接上服務網址 */
export const imageUrl = (u) => (u && u.startsWith("/v1/images/") ? PASS_URL + u : u || "");

// ── AI 服務（主辦方簽章） ──
// G-9：簽章綁定 AI 服務的部署代號與操作，體驗模式或別的操作的簽章不能拿來看真實模式的分數。
// 部署代號向要連的那個 AI 服務查（/v1/health），簽的就是它，與 ai/fairticket_ai/api.py 的 admin_message 一致。
export const adminMessage = (eventId, ts, operation, deployment) =>
  `FairTicket 風險儀表板\n部署:${deployment}\n操作:${operation}\n活動:${eventId}\n時間:${ts}`;
let aiDeployment = null;
async function adminHeaders(signer, eventId, operation) {
  if (!aiDeployment) aiDeployment = getAiHealth().then((h) => h.deployment).catch((e) => { aiDeployment = null; throw e; });
  const deployment = await aiDeployment;
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signer.signMessage(adminMessage(eventId, ts, operation, deployment));
  return { "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig };
}

export async function getRisk(signer, eventId) {
  return request(AI_URL, `/v1/risk/${eventId}`, { headers: await adminHeaders(signer, eventId, "view") });
}
export async function recomputeRisk(signer, eventId) {
  return request(AI_URL, `/v1/risk/${eventId}/recompute`, { method: "POST", headers: await adminHeaders(signer, eventId, "recompute") });
}
export async function markReviewed(signer, eventId, nullifier, reviewed = true) {
  return request(AI_URL, `/v1/risk/${eventId}/review`, { method: "POST", body: { nullifier, reviewed }, headers: await adminHeaders(signer, eventId, "review") });
}

// ── 社群巡檢（AI-6） ──
export async function checkPost(signer, eventId, text) {
  return request(AI_URL, `/v1/posts/${eventId}`, { method: "POST", body: { text }, headers: await adminHeaders(signer, eventId, "post-check") });
}
export async function listPosts(signer, eventId) {
  const r = await request(AI_URL, `/v1/posts/${eventId}`, { headers: await adminHeaders(signer, eventId, "post-list") });
  return { ...r, posts: r.posts || [] };
}
export async function postSamples(signer, eventId) {
  const r = await request(AI_URL, `/v1/posts/${eventId}/samples`, { headers: await adminHeaders(signer, eventId, "post-samples") });
  return { ...r, samples: r.samples || [] };
}

// ── 驗票離線模式（CK-5）：備份待補送清單（只有票號與掃描時間），驗票人員錢包簽章 ──
export const gateMessage = (eventId, ts) => `FairTicket 驗票同步\n活動:${eventId}\n時間:${ts}`;
export async function syncGateSession(signer, eventId, deviceId, pending) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signer.signMessage(gateMessage(eventId, ts));
  return request(PASS_URL, `/v1/gate/${eventId}/session`, {
    method: "POST",
    body: { deviceId, pending },
    headers: { "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(ts), "x-ft-signature": sig },
  });
}

// ── 申訴（被取消票券的持票人 ↔ 主辦方）：簽章格式與 pass-service/src/app.js 相同 ──
const hashText = (t) => keccak256(toUtf8Bytes(t));
const nowTs = () => Math.floor(Date.now() / 1000);
async function signedHeaders(signer, message) {
  return { "x-ft-address": await signer.getAddress(), "x-ft-timestamp": String(message.ts), "x-ft-signature": await signer.signMessage(message.text) };
}
export async function submitAppeal(signer, eventId, tokenId, message) {
  const ts = nowTs();
  const text = `FairTicket 申訴\n活動:${eventId}\n票號:${tokenId}\n時間:${ts}\n內容:${hashText(message)}`;
  return request(PASS_URL, `/v1/appeals/${eventId}/${tokenId}`, { method: "POST", body: { message }, headers: await signedHeaders(signer, { ts, text }) });
}
export async function myAppeals(signer) {
  const ts = nowTs();
  const r = await request(PASS_URL, "/v1/appeals/mine", { method: "POST", body: {}, headers: await signedHeaders(signer, { ts, text: `FairTicket 我的申訴\n時間:${ts}` }) });
  return r.appeals || [];
}
export async function eventAppeals(signer, eventId) {
  const ts = nowTs();
  const r = await request(PASS_URL, `/v1/appeals/${eventId}`, { headers: await signedHeaders(signer, { ts, text: `FairTicket 申訴管理\n活動:${eventId}\n時間:${ts}` }) });
  return r.appeals || [];
}
export async function replyAppeal(signer, eventId, tokenId, reply, wallet) {
  const ts = nowTs();
  const text = `FairTicket 申訴回覆\n活動:${eventId}\n票號:${tokenId}\n時間:${ts}\n內容:${hashText(reply)}`;
  return request(PASS_URL, `/v1/appeals/${eventId}/${tokenId}/reply`, { method: "POST", body: { reply, wallet }, headers: await signedHeaders(signer, { ts, text }) });
}
export const appealStats = (eventId) => request(PASS_URL, `/v1/appeals/${eventId}/stats`).catch(() => null);

// ── 手續費代付 ──
export const relayAction = (action, sig) => request(PASS_URL, "/v1/relay", { method: "POST", body: { action, sig }, timeout: 90_000 }); // 代付會等交易確認
