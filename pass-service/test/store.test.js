// 活動資訊依部署區分（schema 第四版）：用記憶體模擬 Supabase 的查詢介面
const test = require("node:test");
const assert = require("node:assert");
const { supabaseStore } = require("../src/store");

/** 只實作 store.js 用到的 select／eq／limit／order／maybeSingle／upsert／insert */
function fakeSupabase({ columns }) {
  const tables = { events_meta: [], pass_requests: [], gate_sessions: [] };
  const missing = (cols) => cols.find((c) => c !== "*" && !columns.includes(c));
  function query(table) {
    const filters = [];
    let cols = ["*"];
    const run = () => {
      const bad = missing(cols) || filters.map((f) => f[0]).find((c) => !columns.includes(c));
      if (bad) return { data: null, error: { message: `column ${table}.${bad} does not exist` } };
      return { data: tables[table].filter((r) => filters.every(([k, v]) => r[k] === v)), error: null };
    };
    const q = {
      select(c) { cols = c.split(",").map((x) => x.trim()); return q; },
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
      async insert(row) { tables[table].push(row); return { error: null }; },
    };
    return q;
  }
  return { from: query, tables };
}

const COLS = ["event_id", "title", "description", "poster_url", "venue", "organizer_name", "zones", "notice"];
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
  assert.deepEqual(b.schema, { scoped: true, zones: true, appeals: false });
});

test("種子資訊不覆蓋主辦方之後的修改", async () => {
  const client = fakeSupabase({ columns: [...COLS, "deployment"] });
  const s1 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } });
  await s1.upsertEventMeta(1, meta("主辦方改過"));
  const s2 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } }); // 服務重開
  assert.equal((await s2.getEventMeta(1)).title, "主辦方改過");
});

test("舊版 schema（沒有 deployment、zones 欄位）：退回不分部署、不存票區，照常可用", async () => {
  const client = fakeSupabase({ columns: COLS.filter((c) => c !== "zones" && c !== "notice") });
  const s = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("活動") } });
  assert.equal((await s.getEventMeta(1)).title, "活動");
  await s.upsertEventMeta(2, { ...meta("新活動"), zones: [{ name: "搖滾區", color: "" }] });
  assert.equal((await s.getEventMeta(2)).title, "新活動");
  assert.deepEqual(s.schema, { scoped: false, zones: false, appeals: false });
});
