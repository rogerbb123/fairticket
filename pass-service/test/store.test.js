// C-8：鏈下資料依部署區分（含 schema 第四版退路）：用記憶體模擬 Supabase 的查詢介面
const test = require("node:test");
const assert = require("node:assert");
const { supabaseStore, memoryStore } = require("../src/store");

/** C-8：只實作 store.js 用到的假查詢與寫入介面。 */
function fakeSupabase({ columns }) {
  const tables = { events_meta: [], pass_requests: [], gate_sessions: [], appeals: [] };
  const missing = (cols) => cols.find((c) => c !== "*" && !columns.includes(c));
  function query(table) {
    const filters = [];
    let cols = ["*"];
    let patch;
    const run = () => {
      const bad = missing(cols) || filters.map((f) => f[0]).find((c) => !columns.includes(c));
      if (bad) return { data: null, error: { message: `column ${table}.${bad} does not exist` } };
      const rows = tables[table].filter((r) => filters.every(([k, v]) => r[k] === v));
      if (patch) rows.forEach((r) => Object.assign(r, patch));
      return { data: rows, error: null };
    };
    const q = {
      update(row) { patch = row; return q; },
      select(c = "*") { cols = c.split(",").map((x) => x.trim()); return q; },
      eq(k, v) { filters.push([k, v]); return q; },
      limit() { return q; },
      order() { return q; },
      async maybeSingle() { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
      async upsert(row, { onConflict = "event_id" } = {}) {
        const bad = missing(Object.keys(row));
        if (bad) return { error: { message: `column ${bad} does not exist` } };
        const keys = onConflict.split(",");
        const i = tables[table].findIndex((r) => keys.every((k) => r[k] === row[k]));
        if (i >= 0) tables[table][i] = { ...tables[table][i], ...row };
        else tables[table].push(row);
        return { error: null };
      },
      async insert(row) { const bad = missing(Object.keys(row)); if (bad) return { error: { message: `缺少欄位 ${bad}` } }; tables[table].push(row); return { error: null }; },
    };
    return q;
  }
  return { from: query, tables };
}

const COLS = ["event_id", "title", "description", "poster_url", "venue", "organizer_name", "zones", "notice", "seatmap_url", "sections", "category", "gallery"];
const meta = (title) => ({ title, description: "", venue: "", organizer_name: "", poster_url: "", notice: "", zones: [] });

test("新版 schema：不同部署的同一個活動編號互不干擾", async () => {
  const client = fakeSupabase({ columns: [...COLS, "deployment"] });
  const a = supabaseStore({ client, deploymentId: "31337:0xabc:11111111", seedMeta: { 1: meta("舊鏈的活動") } });
  assert.equal((await a.getEventMeta(1)).title, "舊鏈的活動");
  // 本機鏈重開：合約地址一樣，部署區塊雜湊不同
  const b = supabaseStore({ client, deploymentId: "31337:0xabc:22222222", seedMeta: { 1: meta("新鏈的活動") } });
  assert.equal((await b.getEventMeta(1)).title, "新鏈的活動");
  assert.equal((await a.getEventMeta(1)).title, "舊鏈的活動");
  await b.upsertEventMeta(2, meta("主辦方建立"));
  assert.equal(await a.getEventMeta(2), null);
  assert.deepEqual((await b.listEventMeta()).map((m) => m.title), ["新鏈的活動", "主辦方建立"]);
  assert.deepEqual(b.schema, { scoped: true, zones: true, appeals: false, deployment: true, media: true, browse: true });
});

test("種子資訊不覆蓋主辦方之後的修改", async () => {
  const client = fakeSupabase({ columns: [...COLS, "deployment"] });
  const s1 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } });
  await s1.upsertEventMeta(1, meta("主辦方改過"));
  const s2 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } }); // 服務重開
  assert.equal((await s2.getEventMeta(1)).title, "主辦方改過");
});

test("舊版 schema（沒有 deployment、zones 欄位）：退回不分部署、不存票區，照常可用", async () => {
  const client = fakeSupabase({ columns: COLS.filter((c) => !["zones", "notice", "seatmap_url", "sections", "category", "gallery"].includes(c)) });
  const s = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("活動") } });
  assert.equal((await s.getEventMeta(1)).title, "活動");
  await s.upsertEventMeta(2, { ...meta("新活動"), zones: [{ name: "搖滾區", color: "" }] });
  assert.equal((await s.getEventMeta(2)).title, "新活動");
  assert.deepEqual(s.schema, { scoped: false, zones: false, appeals: false, deployment: false, media: false, browse: false });
});

const EXTRA = ["gate_wallet", "device_id", "pending_checkins", "updated_at", "address", "result",
  "nullifier_prefix", "token_id", "wallet", "status", "message", "reply", "replied_at"];

test("C-8：共用資料表的驗票與通行證紀錄依部署區分", async () => {
  const client = fakeSupabase({ columns: [...COLS, ...EXTRA, "deployment"] });
  for (const deploymentId of ["A", "B"]) {
    const s = supabaseStore({ client, deploymentId });
    await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
    await s.logPassRequest({ event_id: 1, address: "fan", result: "ok" });
  }
  assert.deepEqual(client.tables.gate_sessions.map((r) => r.deployment), ["A", "B"]);
  assert.deepEqual(client.tables.pass_requests.map((r) => r.deployment), ["A", "B"]);
});

test("C-8：舊版驗票與通行證仍可寫入，包含沒有 updated_at 的版本", async () => {
  const client = fakeSupabase({ columns: [...COLS, ...EXTRA.filter((c) => c !== "updated_at")] });
  const s = supabaseStore({ client, deploymentId: "A" });
  await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
  await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
  await s.logPassRequest({ event_id: 1, address: "fan", result: "ok" });
  assert.equal(client.tables.gate_sessions.length, 1);
  for (const row of [...client.tables.gate_sessions, ...client.tables.pass_requests]) {
    assert.equal(Object.hasOwn(row, "deployment"), false);
  }
});

for (const kind of ["memory", "supabase", "fallback"]) {
  test(`C-8：${kind} 同票號不同錢包的申訴互不覆蓋`, async () => {
    const client = fakeSupabase({ columns: [...COLS, "deployment", ...(kind === "fallback" ? [] : EXTRA)] });
    const s = kind === "memory" ? memoryStore() : supabaseStore({ client, deploymentId: "A" });
    for (const wallet of ["alice", "bob"]) {
      await s.upsertAppeal({ event_id: 1, token_id: 7, wallet, message: wallet });
    }
    await s.replyAppeal(1, 7, "已回覆", "alice");
    assert.deepEqual(await s.upsertAppeal({ event_id: 1, token_id: 7, wallet: "alice", message: "修改" }), { conflict: true });
    assert.deepEqual(await s.upsertAppeal({ event_id: 1, token_id: 7, wallet: "bob", message: "修改" }), { ok: true });
    const rows = await s.listAppeals({ eventId: 1 });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.wallet === "bob").status, "open");
    assert.equal(rows.find((r) => r.wallet === "alice").reply, "已回覆");
  });
}

test("C-8：第五版只缺新欄位時，僅提醒一次且仍可寫入", async (t) => {
  const client = fakeSupabase({ columns: [...COLS, ...EXTRA, "deployment"] });
  const from = client.from;
  client.from = (table) => {
    if (table !== "gate_sessions") return from(table);
    const q = from(table);
    const select = q.select;
    q.select = (cols) => cols === "deployment"
      ? { limit: async () => ({ error: { message: "C-8：缺少 deployment 欄位" } }) }
      : select(cols);
    return q;
  };
  const warn = t.mock.method(console, "warn", () => {});
  const s = supabaseStore({ client, deploymentId: "A" });
  for (let i = 0; i < 2; i++) {
    await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
    await s.logPassRequest({ event_id: 1, result: "ok" });
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(s.schema.scoped, true);
  assert.equal(s.schema.deployment, false);
  assert.equal(client.tables.gate_sessions.length, 1);
  assert.equal(client.tables.pass_requests.length, 2);
  assert.ok(client.tables.pass_requests.every((r) => !Object.hasOwn(r, "deployment")));
});

test("C-8：記憶體版通行證與驗票紀錄同樣帶部署代號", async () => {
  const s = memoryStore({}, "A");
  await s.logPassRequest({ event_id: 1 });
  await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
  assert.equal(s.passRequests[0].deployment, "A");
  assert.equal([...s.gateSessions.values()][0].deployment, "A");
});
