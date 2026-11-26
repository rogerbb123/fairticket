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

function storageError(table, error) {
  const schemaMismatch = ["42P01", "42703", "42P10", "PGRST204", "PGRST205"].includes(error.code) ||
    /column .*does not exist|schema|no unique constraint/i.test(error.message);
  if (!schemaMismatch) return error instanceof Error ? error : new Error(error.message, { cause: error });
  return Object.assign(new Error("Incompatible Supabase schema for " + table + ": " + error.message, { cause: error }), {
    code: "SUPABASE_SCHEMA_INCOMPATIBLE",
  });
}

function supabaseStore({ url, key, seedMeta = {}, deploymentId = "", client }) {
  if (typeof deploymentId !== "string" || !deploymentId.trim()) {
    throw Object.assign(new Error("Supabase deploymentId is required"), { code: "SUPABASE_DEPLOYMENT_REQUIRED" });
  }
  const sb = client || createClient(url, key, { auth: { persistSession: false } });
  const schema = { zones: true, media: true, browse: true };
  const BUCKET = "event-images";
  const strip = (m) => {
    let out = m;
    if (!schema.media) { const { seatmap_url, sections, ...rest } = out; out = rest; }
    if (!schema.browse) { const { category, gallery, ...rest } = out; out = rest; }
    if (schema.zones) return out;
    const { zones, notice, ...rest } = out;
    return rest;
  };
  const row = (eventId, m) => ({ ...strip(m), deployment: deploymentId, event_id: Number(eventId) });
  const scope = (q) => q.eq("deployment", deploymentId);
  const eventKey = "deployment,event_id";
  const appealKey = "deployment,event_id,token_id,wallet";
  const gateKey = "deployment,event_id,gate_wallet,device_id";

  async function prepareEventMeta() {
    let { error } = await scope(sb.from("events_meta").select("seatmap_url,sections")).limit(1);
    if (error) {
      schema.media = false;
      console.warn("[store] events_meta 缺少 seatmap_url／sections 欄位（第七版），座位圖與分段介紹不會儲存，請重新執行 supabase/schema.sql");
    }
    ({ error } = await scope(sb.from("events_meta").select("category,gallery")).limit(1));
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
    ({ error } = await scope(sb.from("events_meta").select("zones,notice")).limit(1));
    if (error && /zones|notice/.test(error.message)) {
      schema.zones = false;
      console.warn("[store] events_meta 缺少 zones／notice 欄位，請重新執行 supabase/schema.sql");
    }
    // 本機種子活動的展示資訊：這次部署還沒有才寫入（不覆蓋主辦方之後的修改）
    for (const [id, m] of Object.entries(seedMeta)) {
      const { data, error: readError } = await scope(sb.from("events_meta").select("event_id").eq("event_id", Number(id))).maybeSingle();
      if (readError) throw storageError("events_meta", readError);
      if (data) continue;
      let { error: e } = await sb.from("events_meta").upsert(row(id, m), { onConflict: eventKey, ignoreDuplicates: true });
      if (e && /seatmap_url_check/.test(e.message)) {
        // 第八版之前的資料庫只接受 https 座位圖：先不存內建示範座位圖，活動頁會改畫自動示意圖
        console.warn(`[store] 種子活動 #${id} 的示範座位圖需要第八版 schema，暫不儲存座位圖，請重新執行 supabase/schema.sql`);
        ({ error: e } = await sb.from("events_meta").upsert(row(id, { ...m, seatmap_url: "" }), { onConflict: eventKey, ignoreDuplicates: true }));
      }
      if (e) throw storageError("events_meta", e);
    }
  }

  let ready;
  function eventMetaPreparation() {
    ready ??= prepareEventMeta().catch((error) => {
      ready = undefined;
      return error;
    });
    return ready;
  }
  eventMetaPreparation();

  async function requireEventSchema() {
    const error = await eventMetaPreparation();
    if (error) throw error;
  }

  return {
    kind: "supabase",
    deploymentId,
    schema,
    async getEventMeta(eventId) {
      await requireEventSchema();
      const { data, error } = await scope(sb.from("events_meta").select("*").eq("event_id", Number(eventId))).maybeSingle();
      if (error) throw storageError("events_meta", error);
      return data;
    },
    async upsertEventMeta(eventId, m) {
      await requireEventSchema();
      const { error } = await sb.from("events_meta").upsert(row(eventId, m), { onConflict: eventKey });
      if (error) throw storageError("events_meta", error);
    },
    async listEventMeta() {
      await requireEventSchema();
      const { data, error } = await scope(sb.from("events_meta").select("*")).order("event_id");
      if (error) throw storageError("events_meta", error);
      return data;
    },
    async uploadImage(eventId, buf, type, hash) {
      await eventMetaPreparation();
      const folder = (deploymentId || "dev").replace(/[^0-9A-Za-z_-]/g, "-");
      const path = `${folder}/${Number(eventId)}/${hash}.${type.split("/")[1].replace("jpeg", "jpg")}`;
      const { error } = await sb.storage.from(BUCKET).upload(path, buf, { contentType: type, upsert: true, cacheControl: "31536000" });
      if (error) throw error;
      return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
    },
    async upsertAppeal(a) {
      a = { ...a, wallet: a.wallet.toLowerCase() };
      const { data: old, error: readError } = await sb.from("appeals").select("status").eq("deployment", deploymentId).eq("event_id", a.event_id).eq("token_id", a.token_id).eq("wallet", a.wallet).maybeSingle();
      if (readError) throw storageError("appeals", readError);
      if (old?.status === "replied") return { conflict: true };
      const { error } = await sb.from("appeals").upsert({ ...a, deployment: deploymentId, status: "open" }, { onConflict: appealKey });
      if (error) throw storageError("appeals", error);
      return { ok: true };
    },
    async replyAppeal(eventId, tokenId, reply, wallet) {
      const { data, error } = await sb.from("appeals").update({ reply, status: "replied", replied_at: new Date().toISOString() })
        .eq("deployment", deploymentId).eq("event_id", Number(eventId)).eq("token_id", Number(tokenId)).eq("wallet", wallet.toLowerCase()).select().maybeSingle();
      if (error) throw storageError("appeals", error);
      return data;
    },
    async listAppeals({ eventId, wallet } = {}) {
      let q = sb.from("appeals").select("*").eq("deployment", deploymentId);
      if (eventId != null) q = q.eq("event_id", Number(eventId));
      if (wallet) q = q.eq("wallet", wallet.toLowerCase());
      const { data, error } = await q.order("created_at", { ascending: false });
      if (error) throw storageError("appeals", error);
      return data;
    },
    async logPassRequest(row) {
      const { error } = await sb.from("pass_requests").insert({ ...row, deployment: deploymentId });
      if (error) console.warn("[store] 寫入 pass_requests 失敗：", storageError("pass_requests", error).message);
    },
    async saveGateSession(row) {
      row = { ...row, deployment: deploymentId };
      const options = { onConflict: gateKey };
      let { error } = await sb.from("gate_sessions").upsert({ ...row, updated_at: new Date().toISOString() }, options);
      // 舊版 schema 沒有 updated_at：不帶這個欄位再試一次
      if (error && /updated_at/.test(error.message)) ({ error } = await sb.from("gate_sessions").upsert(row, options));
      if (error) throw storageError("gate_sessions", error);
    },
  };
}

function createStore(cfg) {
  if (cfg.supabaseUrl && cfg.supabaseKey) return supabaseStore({ url: cfg.supabaseUrl, key: cfg.supabaseKey, seedMeta: cfg.seedMeta, deploymentId: cfg.deploymentId });
  console.warn("[store] 未設定 SUPABASE_SECRET_KEY，鏈下資料改存記憶體");
  return memoryStore(cfg.seedMeta, cfg.deploymentId);
}

module.exports = { createStore, memoryStore, supabaseStore };
