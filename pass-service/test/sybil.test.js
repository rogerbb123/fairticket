// 紅隊演練人頭名單（DM-3）：存檔、私鑰推導、開獎後的處理步驟與 API
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Wallet } = require("ethers");
const { crewKey, crewStore, newRecord, stepCrew, summarize, MAX_TRIES } = require("../src/sybil");
const { createApp } = require("../src/app");
const { mockIdentity } = require("../src/identity");
const { memoryStore } = require("../src/store");

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ft-sybil-")), "sybil-crews.test.json");
const SECRET = Wallet.createRandom().privateKey;

function crew(tactic, addrs) {
  const rec = newRecord(tactic);
  rec.members = addrs.map((address, i) => ({ i, address, stage: "registered" }));
  rec.next = addrs.length;
  return rec;
}

/** 假的鏈上操作：記下每個呼叫，可以指定某個人頭的某一步失敗幾次 */
function fakeOps({ status = 4, winners = {}, failures = {} } = {}) {
  const calls = [];
  const left = { ...failures };
  const maybeFail = (step, m) => {
    const k = `${step}:${m.address}`;
    if (left[k] > 0) {
      left[k]--;
      throw new Error(`${step} 失敗`);
    }
  };
  let nextToken = 100;
  return {
    calls,
    ops: {
      status: async () => status,
      positions: async () => new Map(Object.entries(winners).map(([a, p]) => [a.toLowerCase(), p])),
      claim: async (m, pos) => { maybeFail("claim", m); calls.push(["claim", m.address, pos]); return nextToken++; },
      release: async (m, id) => { maybeFail("release", m); calls.push(["release", m.address, id]); },
      offer: async (m, id) => { maybeFail("offer", m); calls.push(["offer", m.address, id]); },
      accept: async (m, id) => { maybeFail("accept", m); calls.push(["accept", m.address, id]); },
    },
  };
}

test("私鑰推導：同一場同一序號固定，換角色、序號、活動或部署就不同", () => {
  const k = crewKey(SECRET, "dep-1", 3, "head", 0);
  assert.equal(k, crewKey(SECRET, "dep-1", 3, "head", 0));
  for (const other of [crewKey(SECRET, "dep-1", 3, "buyer", 0), crewKey(SECRET, "dep-1", 3, "head", 1), crewKey(SECRET, "dep-1", 4, "head", 0), crewKey(SECRET, "dep-2", 3, "head", 0)]) {
    assert.notEqual(k, other);
  }
  assert.ok(new Wallet(k).address); // 是合法的私鑰
});

test("名單存檔：重開後讀得回來、檔案不含私鑰；部署代號不同就當作空的", () => {
  const file = tmpFile();
  const a = crewStore(file, "dep-1");
  a.set(7, crew("baseline", ["0xAa"]));
  a.save();
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes(SECRET.slice(2)));
  assert.equal(crewStore(file, "dep-1").get(7).tactic, "baseline");
  assert.equal(crewStore(file, "dep-2").get(7), null);
  assert.equal(crewStore(null, "dep-1").get(7), null); // 不給檔案＝只放記憶體
});

test("開獎前不動作；開獎後分出中籤與未中籤，領票後依手法釋出", async () => {
  const rec = crew("exchange_noise", ["0xA", "0xB", "0xC"]);
  const before = fakeOps({ status: 1 });
  await stepCrew(rec, before.ops, () => {});
  assert.equal(rec.state, "waiting");
  assert.equal(before.calls.length, 0);

  const { ops, calls } = fakeOps({ winners: { "0xA": 0, "0xC": 2 } });
  await stepCrew(rec, ops, () => {});
  assert.equal(rec.state, "done");
  assert.deepEqual(rec.members.map((m) => m.stage), ["done", "lost", "done"]);
  assert.deepEqual(calls.map((c) => c[0]), ["claim", "release", "claim", "release"]);
  assert.deepEqual(summarize(rec), { tactic: "exchange_noise", after: "release", state: "done", count: 3, lost: 1, won: 2, done: 2, failed: 0, funder: null, collector: null, txs: [] });
});

test("0 元轉讓：指定轉讓失敗時下一輪重試，不重複領票", async () => {
  const rec = crew("offchain_mules", ["0xA"]);
  const { ops, calls } = fakeOps({ winners: { "0xA": 0 }, failures: { "accept:0xA": 1 } });
  await stepCrew(rec, ops, () => {});
  assert.equal(rec.members[0].stage, "offered");
  assert.equal(rec.state, "processing");
  await stepCrew(rec, ops, () => {});
  assert.equal(rec.members[0].stage, "done");
  assert.equal(rec.state, "done");
  assert.deepEqual(calls.map((c) => c[0]), ["claim", "offer", "accept"]);
});

test(`一直失敗的人頭重試 ${MAX_TRIES} 次後標為失敗，其他人照常完成`, async () => {
  const rec = crew("baseline", ["0xA", "0xB"]);
  const { ops } = fakeOps({ winners: { "0xA": 0, "0xB": 1 }, failures: { "claim:0xA": 99 } });
  for (let i = 0; i < MAX_TRIES; i++) await stepCrew(rec, ops, () => {});
  assert.equal(rec.members[0].stage, "failed");
  assert.match(rec.members[0].error, /claim 失敗/);
  assert.equal(rec.members[1].stage, "done");
  assert.equal(rec.state, "done");
  assert.equal(summarize(rec).failed, 1);
});

test("服務重開：從存檔的階段接著做（已領票的只做釋出）", async () => {
  const file = tmpFile();
  const s1 = crewStore(file, "dep-1");
  const rec = crew("sweep_ring", ["0xA"]);
  rec.state = "processing";
  Object.assign(rec.members[0], { stage: "claimed", tokenId: "42" });
  s1.set(5, rec);
  s1.save();
  const s2 = crewStore(file, "dep-1");
  const { ops, calls } = fakeOps();
  await stepCrew(s2.get(5), ops, () => s2.save());
  assert.deepEqual(calls, [["release", "0xA", 42n]]);
  assert.equal(crewStore(file, "dep-1").get(5).state, "done");
});

test("活動取消：不再處理", async () => {
  const rec = crew("baseline", ["0xA"]);
  const { ops, calls } = fakeOps({ status: 5 });
  await stepCrew(rec, ops, () => {});
  assert.equal(rec.state, "cancelled");
  assert.equal(calls.length, 0);
});

test("API：查詢演練進度；同一場不能換手法", async () => {
  const organizer = Wallet.createRandom();
  const CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  const file = tmpFile();
  const s = crewStore(file, CONTRACT);
  const rec = crew("baseline", ["0xA", "0xB"]);
  rec.state = "done";
  s.set(1, rec);
  s.save();
  const t = 1_800_000_000;
  const app = createApp({
    cfg: { corsOrigins: ["*"], passSignerKey: SECRET, secretSalt: "s", contractAddress: CONTRACT, demoTools: true, sybilCrewFile: file },
    identity: mockIdentity({ identities: {}, defaultKyc: true }),
    store: memoryStore({}),
    chain: { chainId: async () => 31337, latestBlock: async () => ({ number: 1, timestamp: t }), getOrganizer: async () => organizer.address },
    sponsor: { getAddress: async () => Wallet.createRandom().address },
    now: () => t,
    log: { info() {}, warn() {} },
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const got = await (await fetch(`${base}/v1/demo/sybils/1`)).json();
    assert.equal(got.drill.tactic, "baseline");
    assert.equal(got.drill.count, 2);
    assert.equal((await (await fetch(`${base}/v1/demo/sybils/2`)).json()).drill, null);

    const sig = await organizer.signMessage(`FairTicket 紅隊演練\n活動:1\n時間:${t}`);
    const res = await fetch(`${base}/v1/demo/sybils/1`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": String(t), "x-ft-signature": sig },
      body: JSON.stringify({ count: 5, tactic: "slow_ring" }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, "SYBIL_TACTIC_USED");
  } finally {
    server.close();
  }
});
