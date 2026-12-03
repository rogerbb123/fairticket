const test = require("node:test");
const assert = require("node:assert/strict");
const { Wallet } = require("ethers");
const { createLogCache } = require("../src/logcache");
const { createApp } = require("../src/app");
const address = "0x" + "ab".repeat(20);
const hex = (n) => `0x${n.toString(16)}`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await pause(5); }
  assert.fail("等待快取同步逾時");
}
function fixture(t, options = {}) {
  const state = { latest: 25, fail: false, requests: [], warnings: [], infos: [] };
  const rpc = async (body) => {
    state.requests.push(body);
    if (state.fail) {
      if (state.fail === "拋錯") throw new Error("節點逾時");
      return { error: { message: "節點錯誤" } };
    }
    if (body.method === "eth_blockNumber") return { result: hex(state.latest) };
    const f = body.params[0];
    const logs = [];
    for (let b = Number(f.fromBlock); b <= Number(f.toBlock); b++) {
      const item = { address, blockNumber: hex(b), logIndex: "0x0", topics: ["0xAA", b % 2 ? "0xBB" : "0xCC"], data: "0x" };
      logs.push(item, item);
    }
    return { result: logs.reverse() };
  };
  const cache = createLogCache({ rpc, address, fromBlock: 0, step: 10, confirmations: 2, pollMs: 30,
    log: { warn: (m) => state.warnings.push(m), info: (m) => state.infos.push(m) }, ...options });
  t.after(() => cache.stop());
  return { cache, state };
}

test("首次依序分段，只收已確認區塊；後續補齊不重複且停止後不再輪詢", async (t) => {
  const { cache, state } = fixture(t);
  assert.equal(await cache.query({ address }), null);
  await until(() => cache.status().syncedTo === 23);
  assert.deepEqual(state.requests.filter((r) => r.method === "eth_getLogs").map((r) => r.params[0]),
    [[0, 9], [10, 19], [20, 23]].map(([a, b]) => ({ address, fromBlock: hex(a), toBlock: hex(b) })));
  assert.deepEqual(cache.status(), { ready: true, from: 0, syncedTo: 23, count: 24 });
  state.latest = 30;
  await until(() => cache.status().syncedTo === 28);
  assert.equal(cache.status().count, 29);
  assert.equal(state.infos.filter((s) => s.includes("已同步到")).length, 1);
  cache.stop();
  const count = state.requests.length;
  await pause(65);
  assert.equal(state.requests.length, count);
});

test("查詢 topics 位置、任意值、或條件及大小寫，並依區間排序", async (t) => {
  const { cache } = fixture(t);
  await until(() => cache.status().syncedTo === 23);
  cache.stop();
  const query = (topics) => cache.query({ address: [address.toUpperCase(), address], fromBlock: "0x2", toBlock: "0x5", topics });
  assert.deepEqual((await query([null, "0xbb"])).map((x) => x.blockNumber), ["0x3", "0x5"]);
  assert.equal((await query(["0xaa", ["0xbb", "0xcc"]])).length, 4);
  assert.equal((await query(["0xaa"])).length, 4);
  assert.equal((await query(["0xdd"])).length, 0);
  assert.equal((await query([null, null, "0xff"])).length, 0);
  assert.equal((await query([[], null])).length, 4);
});

test("區塊標籤與省略值、尾段補查及無法回答時回退", async (t) => {
  const { cache, state } = fixture(t);
  await until(() => cache.status().syncedTo === 23);
  cache.stop();
  const result = await cache.query({ address, fromBlock: "earliest", toBlock: "latest", topics: [null] });
  assert.equal(result.length, 26);
  assert.deepEqual(state.requests.at(-1).params[0], { address, fromBlock: "0x18", toBlock: "0x19", topics: [null] });
  assert.deepEqual((await cache.query({ address })).map((x) => x.blockNumber), ["0x19"]);
  assert.equal((await cache.query({ address, fromBlock: "pending", toBlock: "pending" })).length, 1);
  for (const filter of [{ address: "0x其他" }, { address: [address, "0x其他"] }, { address: [] }, { address, blockHash: "0x12" }, { address, fromBlock: "無效" }]) {
    assert.equal(await cache.query(filter), null);
  }
  state.latest = 100;
  assert.equal(await cache.query({ address, fromBlock: "earliest" }), null);
  state.fail = true;
  assert.equal(await cache.query({ address }), null);
  const other = fixture(t, { fromBlock: 5 });
  await until(() => other.cache.status().syncedTo === 23);
  assert.equal(await other.cache.query({ address, fromBlock: "earliest", toBlock: "0xa" }), null);
});

test("節點錯誤及逾時至少等下一輪，恢復後可繼續同步", async (t) => {
  const { cache, state } = fixture(t, { pollMs: 60 });
  state.fail = true;
  await until(() => state.warnings.length === 1);
  const count = state.requests.length;
  await pause(20);
  assert.equal(state.requests.length, count);
  state.fail = "拋錯";
  await until(() => state.warnings.length === 2);
  state.fail = false;
  await until(() => cache.status().syncedTo === 23);
});

test("剩一段即 ready，尚未補完時可補查尾段", async (t) => {
  let release;
  let reads = 0;
  const cache = createLogCache({ address, fromBlock: 0, step: 10, confirmations: 0, log: {}, rpc: async (body) => {
    if (body.method === "eth_blockNumber") return { result: "0x13" };
    if (++reads === 2) await new Promise((r) => { release = r; });
    return { result: [] };
  } });
  t.after(() => { cache.stop(); release?.(); });
  await until(() => release);
  assert.deepEqual(cache.status(), { ready: true, from: 0, syncedTo: 9, count: 0 });
  assert.deepEqual(await cache.query({ address, fromBlock: "0x0", toBlock: "0x13" }), []);
});

test("RPC 快取保留批次 id，混合與部分未命中整包轉發，仍計流量且健康檢查附狀態", async (t) => {
  const forwarded = [], queried = [];
  const status = { ready: true, from: 0, syncedTo: 23, count: 24 };
  const app = createApp({
    cfg: { passSignerKey: Wallet.createRandom().privateKey, secretSalt: "測試", corsOrigins: ["*"], rpcRatePerMin: 8 },
    identity: { mode: "mock" }, store: { kind: "memory" },
    chain: { chainId: async () => 31337, latestBlock: async () => ({ number: 25, timestamp: 1 }), rpc: async (body) => { forwarded.push(body); return body; } },
    logCache: { status: () => status, query: async (f) => { queried.push(f); return f?.address === address ? [f] : null; } },
  });
  // 直接呼叫 Express 路由，避免測試依賴本機連接埠權限。
  async function request(path, body) {
    let status = 200, result;
    const res = { status(code) { status = code; return this; }, json(value) { result = value; return this; } };
    const route = app._router.stack.find((layer) => layer.route?.path === path).route;
    await route.stack[0].handle({ body, ip: "127.0.0.1" }, res, (error) => { throw error; });
    return { status, json: async () => result };
  }
  const post = (body) => request("/v1/rpc", body);
  const calls = ["甲", 7].map((id) => ({ jsonrpc: "2.0", id, method: "eth_getLogs", params: [{ address }] }));
  assert.deepEqual(await (await post(calls)).json(), calls.map((c) => ({ jsonrpc: "2.0", id: c.id, result: [{ address }] })));
  assert.equal(forwarded.length, 0);
  const mixed = [calls[0], { id: 8, method: "eth_blockNumber" }];
  await post(mixed);
  assert.deepEqual(forwarded[0], mixed);
  assert.equal(queried.length, 2);
  const partial = [calls[0], { ...calls[1], params: [{}] }];
  await post(partial);
  assert.deepEqual(forwarded[1], partial);
  assert.deepEqual(await (await post(calls[0])).json(), { jsonrpc: "2.0", id: "甲", result: [{ address }] });
  assert.equal((await post(calls)).status, 429);
  assert.equal(forwarded.length, 2);
  assert.equal((await post({ method: "eth_sendTransaction" })).status, 403);
  assert.deepEqual((await (await request("/v1/health")).json()).logCache, status);
});

test("前端兩個入口先整段查，失敗才分段且保留並行上限與順序", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  for (const [file, name] of [["chain.js", "queryLogs"], ["drawVerification.js", "readLogs"]]) {
    const source = fs.readFileSync(require("node:path").join(__dirname, "../../web/src/lib", file), "utf8");
    const start = source.indexOf(`async function ${name}(`);
    const end = source.indexOf("\n}", start) + 2;
    const read = vm.runInNewContext(`(${source.slice(start, end)})`);
    const calls = [];
    let reject = false, active = 0, maxActive = 0;
    const contract = {
      runner: { provider: { getBlockNumber: async () => 63000 } },
      async queryFilter(_filter, from, to) {
        calls.push([from, to]);
        if (reject && to - from >= 9000) throw new Error("查詢範圍過大");
        maxActive = Math.max(maxActive, ++active);
        await pause(1);
        active--;
        return [from];
      },
    };
    const run = () => name === "queryLogs" ? read(contract, {}, 0) : read(contract, {}, 0, 63000);
    assert.deepEqual(Array.from(await run()), [0]);
    assert.deepEqual(calls, [[0, 63000]]);
    calls.length = 0;
    reject = true;
    assert.deepEqual(Array.from(await run()), [0, 9000, 18000, 27000, 36000, 45000, 54000, 63000]);
    assert.deepEqual(calls.slice(1), Array.from({ length: 8 }, (_, i) => [i * 9000, Math.min(i * 9000 + 8999, 63000)]));
    assert.equal(maxActive, name === "queryLogs" ? 6 : 1);
  }
});
