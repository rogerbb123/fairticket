// C-8：鏈下資料依部署區分（含 schema 第四版退路）：用記憶體模擬 Supabase 的查詢介面
const test = require("node:test");
const assert = require("node:assert/strict");
const { supabaseStore, memoryStore } = require("../src/store");

/** C-8：只實作 store.js 用到的假查詢與寫入介面。 */
function fakeSupabase({ columns, legacy = [], missingTable, keys = {} }) {
  const tables = { events_meta: [], pass_requests: [], gate_sessions: [], appeals: [] };
  const operations = [];
  function query(table) {
    const missing = (cols) => cols.find((c) => c !== "*" && (!columns.includes(c) || (c === "deployment" && legacy.includes(table))));
    const filters = [];
    let cols = ["*"];
    let patch;
    const run = () => {
      operations.push({ table, cols, filters: [...filters] });
      if (missingTable === table) return { error: { message: "schema missing table " + table } };
      const bad = missing([...cols, ...filters.map(([key]) => key)]);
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
      async upsert(row, { onConflict = "event_id", ignoreDuplicates = false } = {}) {
        operations.push({ table, row, onConflict });
        if (keys[table] && keys[table] !== onConflict) return { error: { message: "no unique constraint for " + onConflict } };
        const bad = missing(Object.keys(row));
        if (bad) return { error: { message: `column ${bad} does not exist` } };
        const conflictColumns = onConflict.split(",");
        const i = tables[table].findIndex((r) => conflictColumns.every((k) => r[k] === row[k]));
        if (i < 0) tables[table].push(row);
        else if (!ignoreDuplicates) tables[table][i] = { ...tables[table][i], ...row };
        return { error: null };
      },
      async insert(row) { operations.push({ table, row }); const bad = missing(Object.keys(row)); if (bad) return { error: { message: `缺少欄位 ${bad}` } }; tables[table].push(row); return { error: null }; },
    };
    return q;
  }
  return { from: query, tables, operations };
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
});

test("種子資訊不覆蓋主辦方之後的修改", async () => {
  const client = fakeSupabase({ columns: [...COLS, "deployment"] });
  const s1 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } });
  await s1.upsertEventMeta(1, meta("主辦方改過"));
  const s2 = supabaseStore({ client, deploymentId: "d1", seedMeta: { 1: meta("種子") } }); // 服務重開
  assert.equal((await s2.getEventMeta(1)).title, "主辦方改過");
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

for (const kind of ["memory", "supabase"]) {
  test(`C-8：${kind} 同票號不同錢包的申訴互不覆蓋`, async () => {
    const client = fakeSupabase({ columns: [...COLS, "deployment", ...EXTRA] });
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

test("C-8：記憶體版通行證與驗票紀錄同樣帶部署代號", async () => {
  const s = memoryStore({}, "A");
  await s.logPassRequest({ event_id: 1 });
  await s.saveGateSession({ event_id: 1, gate_wallet: "gate", device_id: "phone" });
  assert.equal(s.passRequests[0].deployment, "A");
  assert.equal([...s.gateSessions.values()][0].deployment, "A");
});

const REAL = "synthetic-real";
const DEMO = "synthetic-demo";
const WALLET = "0x" + "12".repeat(20);
const GATE_KEY = "deployment,event_id,gate_wallet,device_id";
const APPEAL_KEY = "deployment,event_id,token_id,wallet";
const gate = { event_id: 1, gate_wallet: WALLET, device_id: "synthetic-device" };
const pass = { event_id: 1, address: WALLET, result: "ok" };
const appeal = { event_id: 1, token_id: 7, wallet: WALLET, message: "synthetic appeal" };
const schemaError = /schema|deployment|appeals/i;

function fixture({ legacy = [], missingTable, keys = {}, demoSeed } = {}) {
  const client = fakeSupabase({
    columns: [...COLS, ...EXTRA, "deployment"],
    legacy,
    missingTable,
    keys: { events_meta: "deployment,event_id", gate_sessions: GATE_KEY, appeals: APPEAL_KEY, ...keys },
  });
  const real = supabaseStore({ client, deploymentId: REAL });
  const demo = supabaseStore({ client, deploymentId: DEMO, seedMeta: demoSeed });
  return { client, real, demo };
}

test("A: Real and Demo independently read and edit the same event ID", async () => {
  const { real, demo } = fixture();
  await real.upsertEventMeta(1, meta("Real"));
  await demo.upsertEventMeta(1, meta("Demo"));
  assert.deepEqual((await real.listEventMeta()).map(({ title }) => title), ["Real"]);
  assert.deepEqual((await demo.listEventMeta()).map(({ title }) => title), ["Demo"]);
  await real.upsertEventMeta(1, meta("Real edited"));
  assert.equal((await demo.getEventMeta(1)).title, "Demo");
  await demo.upsertEventMeta(1, meta("Demo edited"));
  assert.equal((await real.getEventMeta(1)).title, "Real edited");
  assert.equal((await demo.getEventMeta(1)).title, "Demo edited");
});

test("B: legacy metadata cannot be read without a deployment", async () => {
  const { client, demo } = fixture({ legacy: ["events_meta"] });
  client.tables.events_meta.push({ event_id: 1, title: "Legacy Real event" });
  const results = await Promise.allSettled([demo.getEventMeta(1), demo.listEventMeta()]);
  const unscoped = client.operations.filter(({ table, cols, filters }) =>
    table === "events_meta" && cols?.includes("*") && !filters.some(([key]) => key === "deployment"));
  assert.deepEqual({
    titles: results.flatMap(({ value }) => [value].flat().filter(Boolean).map(({ title }) => title)),
    statuses: results.map(({ status }) => status),
    unscopedReads: unscoped.length,
  }, { titles: [], statuses: ["rejected", "rejected"], unscopedReads: 0 });
  for (const { reason } of results) assert.match(reason.message, schemaError);
});

test("B: legacy metadata blocks unscoped seed and explicit writes", async () => {
  const { client, demo } = fixture({
    legacy: ["events_meta"], keys: { events_meta: "event_id" }, demoSeed: { 1: meta("Demo seed") },
  });
  const [result] = await Promise.allSettled([demo.upsertEventMeta(1, meta("Demo edit"))]);
  const unscoped = client.operations.filter(({ table, row }) => table === "events_meta" && row && !row.deployment);
  assert.deepEqual({ status: result.status, unscopedWrites: unscoped.length, rows: client.tables.events_meta.length },
    { status: "rejected", unscopedWrites: 0, rows: 0 });
  assert.match(result.reason.message, schemaError);
});

test("C: pass and gate records isolate identical event, wallet and device", async () => {
  const { client, real, demo } = fixture();
  await real.logPassRequest({ ...pass, nullifier_prefix: "0x11111111" });
  await demo.logPassRequest({ ...pass, nullifier_prefix: "0x22222222" });
  await real.saveGateSession({ ...gate, pending_checkins: [1] });
  await demo.saveGateSession({ ...gate, pending_checkins: [2] });
  await real.saveGateSession({ ...gate, pending_checkins: [3] });
  assert.deepEqual(client.tables.pass_requests.map((row) => [row.deployment, row.nullifier_prefix]),
    [[REAL, "0x11111111"], [DEMO, "0x22222222"]]);
  assert.deepEqual(client.tables.gate_sessions.map((row) => [row.deployment, row.pending_checkins]),
    [[REAL, [3]], [DEMO, [2]]]);
  assert.deepEqual(client.operations.filter(({ table, row }) => table === "gate_sessions" && row)
    .map(({ onConflict }) => onConflict), [GATE_KEY, GATE_KEY, GATE_KEY]);
});

test("C: legacy pass and gate tables cannot receive unscoped writes", async () => {
  const { client, real, demo } = fixture({
    legacy: ["pass_requests", "gate_sessions"], keys: { gate_sessions: "event_id,gate_wallet,device_id" },
  });
  for (const store of [real, demo]) {
    await Promise.allSettled([store.logPassRequest(pass), store.saveGateSession(gate)]);
  }
  const writes = client.operations.filter(({ table, row }) =>
    ["pass_requests", "gate_sessions"].includes(table) && row && !row.deployment);
  assert.deepEqual({ passRows: client.tables.pass_requests.length, gateRows: client.tables.gate_sessions.length,
    unscopedWrites: writes.length }, { passRows: 0, gateRows: 0, unscopedWrites: 0 });
});

test("D: appeal queries and replies are scoped to their deployment", async () => {
  const { client, real, demo } = fixture();
  await real.upsertAppeal({ ...appeal, message: "Real appeal" });
  await demo.upsertAppeal({ ...appeal, message: "Demo appeal" });
  await real.replyAppeal(1, 7, "Real reply", WALLET);
  const realRows = await real.listAppeals({ eventId: 1, wallet: WALLET });
  const demoRows = await demo.listAppeals({ eventId: 1, wallet: WALLET });
  assert.deepEqual(realRows.map(({ message, status, reply }) => [message, status, reply]),
    [["Real appeal", "replied", "Real reply"]]);
  assert.deepEqual(demoRows.map(({ message, status }) => [message, status]), [["Demo appeal", "open"]]);
  const queries = client.operations.filter(({ table, filters }) => table === "appeals" && filters?.length);
  assert.deepEqual(queries.map(({ filters }) => filters.find(([key]) => key === "deployment")?.[1]),
    [REAL, DEMO, REAL, REAL, DEMO]);
});

test("D: appeal conflict key is independent of the gate schema", async () => {
  const { client, real } = fixture({ legacy: ["gate_sessions"] });
  const [result] = await Promise.allSettled([real.upsertAppeal(appeal)]);
  const keys = client.operations.filter(({ table, row }) => table === "appeals" && row)
    .map(({ onConflict }) => onConflict);
  assert.deepEqual({ keys, status: result.status }, { keys: [APPEAL_KEY], status: "fulfilled" });
});

test("D: missing appeals table cannot report a successful in-memory write", async () => {
  const { real } = fixture({ missingTable: "appeals" });
  await assert.rejects(() => real.upsertAppeal(appeal), { message: schemaError });
});

test("Supabase requires a deployment ID before initiating queries", () => {
  const client = fakeSupabase({ columns: COLS });
  assert.throws(() => supabaseStore({ client, deploymentId: " " }), { code: "SUPABASE_DEPLOYMENT_REQUIRED" });
  assert.deepEqual(client.operations, []);
});

test("event writes report a missing deployment-aware unique constraint", async () => {
  const { demo } = fixture({ keys: { events_meta: "event_id" } });
  await assert.rejects(() => demo.upsertEventMeta(1, meta("Demo")), { code: "SUPABASE_SCHEMA_INCOMPATIBLE" });
});
