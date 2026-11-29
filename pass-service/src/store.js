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
    (!error.code && /column .*does not exist|schema missing table|no unique constraint/i.test(error.message));
  if (!schemaMismatch) return error instanceof Error ? error : Object.assign(new Error(error.message, { cause: error }), { code: error.code });
  return Object.assign(new Error("Supabase 資料表結構不相容（" + table + "）：" + error.message, { cause: error }), {
    code: "SUPABASE_SCHEMA_INCOMPATIBLE",
  });
}

function supabaseStore({ url, key, seedMeta = {}, deploymentId = "", client, now = Date.now }) {
  if (typeof deploymentId !== "string" || !deploymentId.trim()) {
    throw Object.assign(new Error("Supabase 需要設定部署識別碼（deploymentId）"), { code: "SUPABASE_DEPLOYMENT_REQUIRED" });
  }
  const sb = client || createClient(url, key, { auth: { persistSession: false } });
  const BUCKET = "event-images";
  const optionalColumns = ["seatmap_url", "sections", "category", "gallery", "zones", "notice"];
  const schemaRefreshMs = 60_000;
  let missingColumns = new Set();
  const row = (eventId, m) => ({
    ...Object.fromEntries(Object.entries(m).filter(([key]) => !missingColumns.has(key))),
    deployment: deploymentId,
    event_id: Number(eventId),
  });
  const scope = (q) => q.eq("deployment", deploymentId);
  const eventKey = "deployment,event_id";
  const appealKey = "deployment,event_id,token_id,wallet";
  const gateKey = "deployment,event_id,gate_wallet,device_id";

  async function probeEventSchema() {
    const { error } = await scope(sb.from("events_meta").select("deployment,event_id")).limit(1);
    if (error) throw storageError("events_meta", error);

    const missing = new Set();
    let remaining = optionalColumns;
    while (remaining.length) {
      const { error: optionalError } = await scope(sb.from("events_meta").select(remaining.join(","))).limit(1);
      if (!optionalError) break;
      const message = optionalError.message || "";
      const column = optionalError.code === "42703"
        ? message.match(/column (?:[\w"]+\.)?"?(\w+)"? does not exist/i)?.[1]
        : optionalError.code === "PGRST204" ? message.match(/find the '(\w+)' column/i)?.[1] : undefined;
      if (!remaining.includes(column)) throw storageError("events_meta", optionalError);
      missing.add(column);
      remaining = remaining.filter((name) => name !== column);
    }
    missingColumns = missing;
  }

  const seedErrors = new Map();
  async function seedEvents() {
    for (const [id, m] of Object.entries(seedMeta)) {
      try {
        let { error } = await sb.from("events_meta").upsert(row(id, m), { onConflict: eventKey, ignoreDuplicates: true });
        if (error && /seatmap_url_check/.test(error.message)) {
          // 舊版 schema 只接受 https 座位圖，改用前端示意圖。
          ({ error } = await sb.from("events_meta").upsert(row(id, { ...m, seatmap_url: "" }), { onConflict: eventKey, ignoreDuplicates: true }));
        }
        if (error) throw error;
      } catch (cause) {
        const error = storageError("events_meta", cause);
        console.warn("[store] 種子活動寫入失敗", { eventId: Number(id), code: error.code ?? cause.code, message: error.message });
        if (error.code === "SUPABASE_SCHEMA_INCOMPATIBLE") throw error;
        seedErrors.set(Number(id), error);
      }
    }
  }

  let seedsReady = false;
  let ready;
  let readyUntil = 0;
  let failures = 0;
  async function prepareEventMeta() {
    await probeEventSchema();
    if (!seedsReady) {
      await seedEvents();
      seedsReady = true;
    }
    failures = 0;
    readyUntil = missingColumns.size ? now() + schemaRefreshMs : Infinity;
  }

  function eventMetaPreparation() {
    if (!ready || now() >= readyUntil) {
      // 設定有效期前，併發請求共用同一個進行中的 Promise。
      readyUntil = Infinity;
      ready = prepareEventMeta().catch((cause) => {
        const error = storageError("events_meta", cause);
        const incompatible = ["SUPABASE_SCHEMA_INCOMPATIBLE", "42501", "PGRST301", "PGRST302"].includes(error.code);
        readyUntil = now() + (incompatible ? schemaRefreshMs : Math.min(1000 * 2 ** Math.min(failures++, 5), 30_000));
        return error;
      });
    }
    return ready;
  }

  async function requireEventSchema() {
    const error = await eventMetaPreparation();
    if (error) throw error;
  }

  let bucketReady;
  function prepareBucket() {
    bucketReady ??= Promise.resolve().then(() => sb.storage?.createBucket(BUCKET, {
      public: true, fileSizeLimit: 5 * 1024 * 1024, allowedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
    })).catch(() => {});
    return bucketReady;
  }

  return {
    kind: "supabase",
    deploymentId,
    async getEventMeta(eventId) {
      await requireEventSchema();
      const { data, error } = await scope(sb.from("events_meta").select("*").eq("event_id", Number(eventId))).maybeSingle();
      if (error) throw storageError("events_meta", error);
      if (!data && seedErrors.has(Number(eventId))) throw seedErrors.get(Number(eventId));
      return data;
    },
    async upsertEventMeta(eventId, m) {
      await requireEventSchema();
      const { error } = await sb.from("events_meta").upsert(row(eventId, m), { onConflict: eventKey });
      if (error) throw storageError("events_meta", error);
      seedErrors.delete(Number(eventId));
    },
    async listEventMeta() {
      await requireEventSchema();
      const { data, error } = await scope(sb.from("events_meta").select("*")).order("event_id");
      if (error) throw storageError("events_meta", error);
      return data;
    },
    async uploadImage(eventId, buf, type, hash) {
      await requireEventSchema();
      await prepareBucket();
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
