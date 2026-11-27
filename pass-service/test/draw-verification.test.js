const assert = require("node:assert/strict");
const { test } = require("node:test");
const { keccak256 } = require("ethers");
const { computeRandomness, shuffle } = require("../../contracts/lib/lottery");
const { runVerification } = require("../../scripts/verify-draw");

const seed = "0x" + "11".repeat(32);
const hash = "0x" + "22".repeat(32);
const different = "0x" + "33".repeat(32);
const randomness = computeRandomness(seed, hash);

function fixture(count = 4) {
  const info = {
    organizer: "0x" + "aa".repeat(20), mode: 0n, drawBlock: 10n, drawCursor: BigInt(count),
    seedCommit: keccak256(seed), randomness, winners: BigInt(count ? 2 : 0), zoneCount: 2n,
  };
  // Assign preferences in the independently computed order to exercise both branches and the sentinel.
  const entries = Array.from({ length: count }, (_, position) => ({
    position, wallet: "0x" + String(position + 1).padStart(40, "0"),
    nullifier: "0x" + String(position + 1).padStart(64, "0"), pref1: 0, pref2: 255,
  }));
  const order = shuffle(entries, randomness);
  if (count) order[1].pref2 = 1;
  const queue = order.map((entry, i) => ({ ...entry, assigned: [0, 1, 255, 255][i] }));
  const events = {
    SeedRevealed: [{ args: { seed, blockHash: hash, randomness } }],
    Registered: entries.map((args) => ({ args })).reverse(),
    QueueJoined: [],
  };
  const state = { status: 4n, block: { hash }, chain: "0x190", queueLength: count };
  const contract = {
    filters: Object.fromEntries(Object.keys(events).map((key) => [key, () => key])),
    async getEventInfo(_id, overrides) {
      assert.deepEqual(overrides, { blockTag: 20 });
      return [info, state.status];
    },
    async queryFilter(key, start, end) {
      assert.ok(end <= 20 && start <= end);
      return events[key];
    },
    async getZones() { return [{ supply: 1n }, { supply: 1n }]; },
    async queueLength() { return state.queueLength; },
    async getQueue(_id, _zone, offset, limit) { return queue.slice(offset, offset + limit); },
  };
  const provider = {
    async send(method) {
      assert.equal(method, "eth_chainId");
      return state.chain;
    },
    async getBlockNumber() { return 20; },
    async getBlock(number) {
      assert.equal(number, 10);
      return state.block;
    },
  };
  return { input: { contract, provider, eventId: 1, fromBlock: 1, chainId: 400 }, info, queue, events, state };
}

async function webResult(input) {
  const { verifyDraw } = await import("../../web/src/lib/drawVerification.js");
  return verifyDraw(input);
}

test("completed draw verifies first choice, second choice, and unallocated entries", async () => {
  const result = await webResult(fixture().input);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.alloc, [0, 1, 255, 255]);
  assert.equal(result.winners, 2);
  assert.equal(result.waitlist, 2);
});

const cases = [
  ["seed commitment mismatch", ({ info }) => { info.seedCommit = different; }, "failed", "commitment"],
  ["revealed block hash mismatch", ({ events }) => { events.SeedRevealed[0].args.blockHash = different; }, "failed", "block-hash"],
  ["event randomness mismatch", ({ events }) => { events.SeedRevealed[0].args.randomness = different; }, "failed", "randomness"],
  ["stored randomness mismatch", ({ info }) => { info.randomness = different; }, "failed", "randomness"],
  ["queue order mismatch", ({ queue }) => { [queue[0], queue[1]] = [queue[1], queue[0]]; }, "failed", "order"],
  ["allocation mismatch", ({ queue }) => { queue[1].assigned = 255; }, "failed", "allocation"],
  ["missing block", ({ state }) => { state.block = null; }, "unavailable", "block"],
  ["rejected block RPC", ({ input }) => { input.provider.getBlock = async () => { throw Error("RPC unavailable"); }; }, "unavailable", "block"],
  ["missing registrations, including trailing events", ({ events }) => { events.Registered.shift(); }, "unavailable", "registrations"],
  ["duplicate registration positions", ({ events }) => { events.Registered[0].args.position = 0; }, "unavailable", "registrations"],
  ["missing reveal in a completed draw", ({ events }) => { events.SeedRevealed.length = 0; }, "unavailable", "reveal"],
  ["queue length mismatch", ({ state }) => { state.queueLength--; }, "unavailable", "queue-length"],
  ["truncated queue page", ({ queue }) => { queue.pop(); }, "unavailable", "queue-length"],
  ["incorrect RPC chain", ({ state }) => { state.chain = "0x1"; }, "unavailable", "chain"],
  ["not revealed", ({ state }) => { state.status = 2n; }, "unrevealed"],
  ["revealed and still drawing", ({ state }) => { state.status = 3n; }, "drawing"],
];

for (const [name, change, status, code] of cases) {
  test(name, async () => {
    const data = fixture();
    change(data);
    const result = await webResult(data.input);
    assert.equal(result.status, status);
    assert.equal(result.code, code);
    assert.equal(result.order, undefined);
  });
}

test("completed draw with no entrants verifies without reading queue entries", async () => {
  const data = fixture(0);
  data.input.contract.getQueue = async () => assert.fail("empty result should not read queue entries");
  const result = await webResult(data.input);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.order, []);
});

test("post-draw waitlist entries do not enter the original shuffle", async () => {
  const data = fixture();
  data.events.QueueJoined.push({ args: { position: 4n, zone: 1n } });
  data.state.queueLength++;
  data.queue.push({ wallet: data.info.organizer, assigned: 255 });
  const result = await webResult(data.input);
  assert.equal(result.status, "verified");
  assert.equal(result.order.length, 4);
  assert.equal(result.lateJoins, 1);
});

test("Web and CLI agree on fixed evidence and the CLI maps statuses to 0, 1, and 2", async () => {
  for (const [change, exit] of [[() => {}, 0], ...cases.map(([, mutate, status]) => [
    mutate, status === "unrevealed" || status === "drawing" ? 2 : 1,
  ])]) {
    const data = fixture();
    change(data);
    const web = await webResult(data.input);
    const lines = [];
    assert.equal(await runVerification(data.input, (line) => lines.push(line)), exit);
    assert.equal(lines[0], web.message);
    assert.equal(lines.length > 1, exit === 0);
    if (exit === 0) assert.match(lines[1], /4 位原始登記者、2 位中籤、2 位候補/u);
  }
});

test("checked-in Demo deployment can be loaded under the normal CLI network name", () => {
  const demo = require("../../deployments/metestnetdemo.json");
  const real = require("../../deployments/metestnet.json");
  assert.equal(demo.network, "metestnetdemo");
  assert.equal(demo.chainId, 400);
  assert.equal(demo.address, "0xD62d3CFf6fB062D4962D7967cB6D68cA96e76374");
  assert.equal(demo.deployBlock, 5542111);
  assert.notEqual(demo.address, real.address);
});
