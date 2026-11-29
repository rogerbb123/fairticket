// Run explicitly: node --test tests/privacy/identity-audit.cjs
const assert = require("node:assert/strict");
const test = require("node:test");
const { Wallet } = require("ethers");
const { createApp } = require("../../pass-service/src/app");
const { passAuthMessage } = require("../../pass-service/src/signing");
const { mockIdentity } = require("../../pass-service/src/identity");
const { memoryStore, supabaseStore } = require("../../pass-service/src/store");

test("public eligibility lookup is unavailable and does not consult identity", async (t) => {
  const owner = Wallet.createRandom();
  const { base, lookup } = await eligibilityFixture(t, "real", owner);
  const response = await fetch(base + "/v1/identity/" + owner.address);
  assert.equal(response.status, 404);
  assert.doesNotMatch(await response.text(), /hasMeId|kycVerified|kycLevel|did:fixture|nullifier/);
  assert.equal(lookup.mock.callCount(), 0);
});

test("pass eligibility checks reject forged and expired proofs before identity lookup", async (t) => {
  const owner = Wallet.createRandom();
  const other = Wallet.createRandom();
  const { request, lookup, contract } = await eligibilityFixture(t, "real", owner);
  const validUntil = TEST_NOW + 60;
  const forged = await other.signMessage(passAuthMessage(owner.address, validUntil, "real", contract));
  const expired = await owner.signMessage(passAuthMessage(owner.address, TEST_NOW - 1, "real", contract));

  for (const auth of [undefined, { until: validUntil, sig: forged }, { until: TEST_NOW - 1, sig: expired }]) {
    const response = await request(auth);
    assert.equal((await response.json()).error.code, "AUTH_INVALID");
  }
  assert.equal(lookup.mock.callCount(), 0);
});

const TEST_NOW = 1_800_000_000;

async function eligibilityFixture(t, deploymentId, owner) {
  const identity = mockIdentity({
    defaultKyc: false,
    identities: { [owner.address.toLowerCase()]: { did: "did:fixture:private", hasMeId: true, kyc: true } },
  });
  const lookup = t.mock.method(identity, "lookup");
  const contract = "0x" + (deploymentId === "real" ? "12" : "34").repeat(20);
  const app = createApp({
    cfg: {
      corsOrigins: [], deploymentId, contractAddress: contract,
      passSignerKey: Wallet.createRandom().privateKey, secretSalt: "synthetic-audit",
    },
    identity,
    store: memoryStore(),
    now: () => TEST_NOW,
    chainNow: async () => TEST_NOW,
    chain: { chainId: async () => 400, getOrganizer: async () => owner.address },
    log: {},
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  const base = "http://127.0.0.1:" + server.address().port;
  return {
    base, lookup, contract,
    request: (auth) => fetch(base + "/v1/pass", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: owner.address, eventId: 1, auth }),
    }),
  };
}

for (const [source, target] of [["real", "demo"], ["demo", "real"]]) {
  test("pass proof from " + source + " must not disclose eligibility on " + target, async (t) => {
    const owner = Wallet.createRandom();
    const from = await eligibilityFixture(t, source, owner);
    const to = await eligibilityFixture(t, target, owner);
    const until = TEST_NOW + 60;
    const auth = { until, sig: await owner.signMessage(passAuthMessage(owner.address, until, source, from.contract)) };
    const accepted = await from.request(auth);
    assert.equal(accepted.status, 200);
    assert.deepEqual(Object.keys(await accepted.json()).sort(), ["expiry", "nullifier", "pass"]);
    assert.equal(from.lookup.mock.callCount(), 1);

    const replay = await to.request(auth);
    const result = await replay.json();
    assert.equal(replay.status, 401);
    assert.deepEqual({ code: result.error?.code, lookups: to.lookup.mock.callCount() },
      { code: "AUTH_INVALID", lookups: 0 });
  });
}

test("legacy metadata client rejects scoped reads when deployment is missing", async () => {
  const reads = [];
  const sharedRow = { event_id: 1, title: "Synthetic shared metadata" };
  const client = {
    from(table) {
      let columns;
      const filters = [];
      const q = {
        select(value) { columns = value; return q; },
        limit() { return q; },
        eq(key, value) { filters.push([key, value]); return q; },
        then(resolve) {
          reads.push({ table, columns, filters });
          return Promise.resolve(columns?.includes("deployment")
            ? { error: { code: "42703", message: "column events_meta.deployment does not exist" } }
            : { data: [], error: null }).then(resolve);
        },
        async maybeSingle() {
          reads.push({ table, filters });
          return filters.some(([key]) => key === "deployment")
            ? { data: null, error: { code: "42703", message: "column events_meta.deployment does not exist" } }
            : { data: sharedRow, error: null };
        },
      };
      return q;
    },
  };
  const real = supabaseStore({ client, deploymentId: "synthetic-real" });
  const demo = supabaseStore({ client, deploymentId: "synthetic-demo" });
  for (const store of [real, demo]) {
    await assert.rejects(() => store.getEventMeta(1), { code: "SUPABASE_SCHEMA_INCOMPATIBLE" });
  }
  assert.deepEqual(reads, ["synthetic-real", "synthetic-demo"].map((deployment) => ({
    table: "events_meta", columns: "deployment,event_id", filters: [["deployment", deployment]],
  })));
});

test("appeal details are confined to the caller or the correct event organizer", async () => {
  const { myAppealsMessage, organizerAppealsMessage } = require("../../pass-service/src/app");
  const owner = Wallet.createRandom();
  const organizer = Wallet.createRandom();
  const other = Wallet.createRandom();
  const store = memoryStore();
  await store.upsertAppeal({ event_id: 1, token_id: 1, wallet: owner.address, message: "Synthetic appeal" });
  const app = createApp({
    cfg: { corsOrigins: [], passSignerKey: Wallet.createRandom().privateKey, secretSalt: "synthetic-audit" },
    identity: mockIdentity({}),
    store,
    chain: { getOrganizer: async (id) => id === 1 ? organizer.address : other.address },
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
    const base = "http://127.0.0.1:" + server.address().port;
    const ts = Math.floor(Date.now() / 1000);
    const headers = async (wallet, message) => ({
      "x-ft-address": wallet.address, "x-ft-timestamp": String(ts),
      "x-ft-signature": await wallet.signMessage(message),
    });
    const mine = async (wallet) => {
      const res = await fetch(base + "/v1/appeals/mine", {
        method: "POST", headers: await headers(wallet, myAppealsMessage(ts)),
      });
      assert.equal(res.status, 200);
      return (await res.json()).appeals;
    };
    assert.equal((await mine(owner)).length, 1);
    assert.deepEqual(await mine(other), []);
    const ownEvent = await fetch(base + "/v1/appeals/1", {
      headers: await headers(organizer, organizerAppealsMessage(1, ts)),
    });
    assert.equal(ownEvent.status, 200);
    assert.equal((await ownEvent.json()).appeals.length, 1);
    const otherEvent = await fetch(base + "/v1/appeals/2", {
      headers: await headers(organizer, organizerAppealsMessage(2, ts)),
    });
    assert.equal(otherEvent.status, 403);
    assert.doesNotMatch(await otherEvent.text(), /Synthetic appeal/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
