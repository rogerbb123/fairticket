// 鏈下資料（規格書第 15 節）：有 Supabase secret key 時寫入 Supabase，否則存在記憶體（重啟即消失）。
const { createClient } = require("@supabase/supabase-js");

function memoryStore(seedMeta = {}, deploymentId = "") {
  const meta = new Map(Object.entries(seedMeta).map(([id, m]) => [Number(id), { event_id: Number(id), ...m }]));
  const images = new Map(); // 記憶體模式的上傳圖片（重啟就消失，只供本機 demo）
  const passRequests = [];
  const gateSessions = new Map();
  const appeals = new Map(); // C-8：申訴依票號與錢包區分
  return {
    kind: "memory",
    async uploadImage(eventId, buf, type, hash) {
      await ready;
      const folder = (deploymentId || "dev").replace(/[^0-9A-Za-z_-]/g, "-");
      const path = `${folder}/${Number(eventId)}/${hash}.${type.split("/")[1].replace("jpeg", "jpg")}`;
      const { error } = await sb.storage.from(BUCKET).upload(path, buf, { contentType: type, upsert: true, cacheControl: "31536000" });
      if (error) throw error;
      return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
    },
    async upsertAppeal(a) {
      a = { ...a, wallet: a.wallet.toLowerCase() };
      const key = `${a.event_id}:${a.token_id}:${a.wallet}`;
      const old = appeals.get(key);
      if (old?.status === "replied") return { conflict: true };
      appeals.set(key, { ...old, ...a, status: "open", created_at: old?.created_at || new Date().toISOString() });
      return { ok: true };
    },
    async replyAppeal(eventId, tokenId, reply, wallet) {
      const key = `${eventId}:${tokenId}:${wallet.toLowerCase()}`;
      const old = appeals.get(key);
      if (!old) return null;
      appeals.set(key, { ...old, reply, status: "replied", replied_at: new Date().toISOString() });
      return appeals.get(key);
    },
    async listAppeals({ eventId, wallet } = {}) {
      return [...appeals.values()].filter((a) => (eventId == null || a.event_id === Number(eventId)) && (!wallet || a.wallet === wallet.toLowerCase()));
    },
    async getEventMeta(eventId) {
      return meta.get(Number(eventId)) || null;
    },
    async upsertEventMeta(eventId, m) {
      meta.set(Number(eventId), { event_id: Number(eventId), ...m, created_at: new Date().toISOString() });
    },
    async listEventMeta() {
      return [...meta.values()];
    },
    async uploadImage(eventId, buf, type, hash) {
      const name = `${hash}.${type.split("/")[1].replace("jpeg", "jpg")}`;
      images.set(name, { buf, type });
      return `/v1/images/${name}`;
    },
    async getImage(name) {
      return images.get(name) || null;
    },
    async logPassRequest(row) {
      passRequests.push({ ...row, deployment: deploymentId, requested_at: new Date().toISOString() });
    },
    async saveGateSession(row) {
      gateSessions.set(`${row.event_id}:${row.gate_wallet}:${row.device_id}`, { ...row, deployment: deploymentId, updated_at: new Date().toISOString() });
    },
    passRequests,
    gateSessions,
  };
}

/**
 * Supabase：活動資訊（events_meta）依「部署代號」分開存（schema 第四版）。
 * 本機鏈每次 npm run dev 都是全新的鏈、活動編號從 1 重來，不分開的話會讀到上一條鏈的活動名稱；
 * 測試網重新部署時也一樣。資料庫還沒跑新版 schema.sql 時，自動退回舊的讀寫方式並提醒。
 */
function supabaseStore({ url, key, seedMeta = {}, deploymentId = "", client }) {
  const sb = client || createClient(url, key, { auth: { persistSession: false } });
  const schema = { scoped: true, zones: true, appeals: true, deployment: true, media: true, browse: true };
  const BUCKET = "event-images";
  const fallback = memoryStore(); // appeals 資料表還沒建立時，申訴暫存在記憶體
  const strip = (m) => {
    let out = m;
    if (!schema.media) { const { seatmap_url, sections, ...rest } = out; out = rest; }
    if (!schema.browse) { const { category, gallery, ...rest } = out; out = rest; }
    if (schema.zones) return out;
    const { zones, notice, ...rest } = out;
    return rest;
  };
  const row = (eventId, m) => ({ ...(schema.scoped ? { deployment: deploymentId } : {}), event_id: Number(eventId), ...strip(m) });
  const scope = (q) => (schema.scoped ? q.eq("deployment", deploymentId) : q);
  const conflict = () => (schema.scoped ? "deployment,event_id" : "event_id");

  const ready = (async () => {
    // 偵測資料庫是否已跑新版 schema.sql
    let { error } = await sb.from("events_meta").select("deployment").limit(1);
    if (error && /deployment/.test(error.message)) {
      schema.scoped = false;
      console.warn("[store] events_meta 還沒有 deployment 欄位：活動資訊不會依部署區分，請重新執行 supabase/schema.sql");
    }
    ({ error } = await sb.from("appeals").select("token_id").limit(1));
    if (error) {
      schema.appeals = false;
      console.warn("[store] 還沒有 appeals 資料表：申訴暫存在記憶體（重啟會消失），請重新執行 supabase/schema.sql");
    }
    ({ error } = await sb.from("events_meta").select("seatmap_url,sections").limit(1));
    if (error) {
      schema.media = false;
      console.warn("[store] events_meta 缺少 seatmap_url／sections 欄位（第七版），座位圖與分段介紹不會儲存，請重新執行 supabase/schema.sql");
    }
    ({ error } = await sb.from("events_meta").select("category,gallery").limit(1));
    if (error) {
      schema.browse = false;
      console.warn("[store] events_meta 缺少 category／gallery 欄位（第九版），活動分類與相簿不會儲存，請重新執行 supabase/schema.sql");
    }
    // 圖片 bucket（第七版 schema 也會建立；這裡再補一次，已存在就略過）
    try {
      await sb.storage?.createBucket(BUCKET, { public: true, fileSizeLimit: 5 * 1024 * 1024, allowedMimeTypes: ["image/jpeg", "image/png", "image/webp"] });
    } catch {
      /* 已存在或沒有權限：上傳時再回報 */
    }
    ({ error } = await sb.from("events_meta").select("zones,notice").limit(1));
    if (error && /zones|notice/.test(error.message)) {
      schema.zones = false;
      console.warn("[store] events_meta 缺少 zones／notice 欄位，請重新執行 supabase/schema.sql");
    }
    // C-8：第六版欄位尚未建立時，保留舊版寫入方式。
    ({ error } = await sb.from("gate_sessions").select("deployment").limit(1));
    if (error && /deployment/.test(error.message)) {
      schema.deployment = false;
      console.warn("[store] C-8：尚未升級第六版，驗票與通行證紀錄不分部署，請重新執行 supabase/schema.sql");
    }
    // 本機種子活動的展示資訊：這次部署還沒有才寫入（不覆蓋主辦方之後的修改）
    for (const [id, m] of Object.entries(seedMeta)) {
      const { data } = await scope(sb.from("events_meta").select("event_id").eq("event_id", Number(id))).maybeSingle();
      if (data) continue;
      let { error: e } = await sb.from("events_meta").upsert(row(id, m), { onConflict: conflict() });
      if (e && /seatmap_url_check/.test(e.message)) {
        // 第八版之前的資料庫只接受 https 座位圖：先不存內建示範座位圖，活動頁會改畫自動示意圖
        console.warn(`[store] 種子活動 #${id} 的示範座位圖需要第八版 schema，暫不儲存座位圖，請重新執行 supabase/schema.sql`);
        ({ error: e } = await sb.from("events_meta").upsert(row(id, { ...m, seatmap_url: "" }), { onConflict: conflict() }));
      }
      if (e) console.warn(`[store] 寫入種子活動 #${id} 資訊失敗：${e.message}`);
    }
  })().catch((e) => console.warn("[store] 寫入種子活動資訊失敗：", e.message));

  return {
    kind: "supabase",
    deploymentId,
    schema,
    async getEventMeta(eventId) {
      await ready;
      const { data, error } = await scope(sb.from("events_meta").select("*").eq("event_id", Number(eventId))).maybeSingle();
      if (error) throw error;
      return data;
    },
    async upsertEventMeta(eventId, m) {
      await ready;
      const { error } = await sb.from("events_meta").upsert(row(eventId, m), { onConflict: conflict() });
      if (error) throw error;
    },
    async listEventMeta() {
      await ready;
      const { data, error } = await scope(sb.from("events_meta").select("*")).order("event_id");
      if (error) throw error;
      return data;
    },
    async uploadImage(eventId, buf, type, hash) {
      await ready;
      const folder = (deploymentId || "dev").replace(/[^0-9A-Za-z_-]/g, "-");
      const path = `${folder}/${Number(eventId)}/${hash}.${type.split("/")[1].replace("jpeg", "jpg")}`;
      const { error } = await sb.storage.from(BUCKET).upload(path, buf, { contentType: type, upsert: true, cacheControl: "31536000" });
      if (error) throw error;
      return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
    },
    async upsertAppeal(a) {
      await ready;
      a = { ...a, wallet: a.wallet.toLowerCase() };
      if (!schema.appeals) return fallback.upsertAppeal(a);
      const { data: old } = await sb.from("appeals").select("status").eq("deployment", deploymentId).eq("event_id", a.event_id).eq("token_id", a.token_id).eq("wallet", a.wallet).maybeSingle();
      if (old?.status === "replied") return { conflict: true };
      const { error } = await sb.from("appeals").upsert({ deployment: deploymentId, ...a, status: "open" }, { onConflict: `deployment,event_id,token_id${schema.deployment ? ",wallet" : ""}` });
      if (error) throw error;
      return { ok: true };
    },
    async replyAppeal(eventId, tokenId, reply, wallet) {
      await ready;
      if (!schema.appeals) return fallback.replyAppeal(eventId, tokenId, reply, wallet);
      const { data, error } = await sb.from("appeals").update({ reply, status: "replied", replied_at: new Date().toISOString() })
        .eq("deployment", deploymentId).eq("event_id", Number(eventId)).eq("token_id", Number(tokenId)).eq("wallet", wallet.toLowerCase()).select().maybeSingle();
      if (error) throw error;
      return data;
    },
    async listAppeals({ eventId, wallet } = {}) {
      await ready;
      if (!schema.appeals) return fallback.listAppeals({ eventId, wallet });
      let q = sb.from("appeals").select("*").eq("deployment", deploymentId);
      if (eventId != null) q = q.eq("event_id", Number(eventId));
      if (wallet) q = q.eq("wallet", wallet.toLowerCase());
      const { data, error } = await q.order("created_at", { ascending: false });
      if (error) throw error;
      return data;
    },
    async logPassRequest(row) {
      await ready;
      const { error } = await sb.from("pass_requests").insert({ ...row, ...(schema.deployment ? { deployment: deploymentId } : {}) });
      if (error) console.warn("[store] 寫入 pass_requests 失敗：", error.message);
    },
    async saveGateSession(row) {
      await ready;
      row = { ...row, ...(schema.deployment ? { deployment: deploymentId } : {}) };
      const options = { onConflict: `${schema.deployment ? "deployment," : ""}event_id,gate_wallet,device_id` };
      let { error } = await sb.from("gate_sessions").upsert({ ...row, updated_at: new Date().toISOString() }, options);
      // 舊版 schema 沒有 updated_at：不帶這個欄位再試一次
      if (error && /updated_at/.test(error.message)) ({ error } = await sb.from("gate_sessions").upsert(row, options));
      if (error) throw error;
    },
  };
}

function createStore(cfg) {
  if (cfg.supabaseUrl && cfg.supabaseKey) return supabaseStore({ url: cfg.supabaseUrl, key: cfg.supabaseKey, seedMeta: cfg.seedMeta, deploymentId: cfg.deploymentId });
  console.warn("[store] 未設定 SUPABASE_SECRET_KEY，鏈下資料改存記憶體");
  return memoryStore(cfg.seedMeta, cfg.deploymentId);
}

module.exports = { createStore, memoryStore, supabaseStore };
