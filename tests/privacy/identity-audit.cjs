// Run explicitly: node --test tests/privacy/identity-audit.cjs
const assert = require("node:assert/strict");
const test = require("node:test");
const { Wallet } = require("ethers");
const { createApp } = require("../../pass-service/src/app");
const { mockIdentity } = require("../../pass-service/src/identity");
const { memoryStore, supabaseStore } = require("../../pass-service/src/store");

test("public eligibility response excludes full DID and Nullifier", async (t) => {
  const wallet = "0x" + "12".repeat(20);
  const app = createApp({
    cfg: { corsOrigins: [], passSignerKey: Wallet.createRandom().privateKey, secretSalt: "synthetic-audit" },
    identity: mockIdentity({ identities: { [wallet]: { did: "did:fixture:private", hasMeId: true, kyc: true } } }),
    store: memoryStore(),
    chain: {},
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/identity/${wallet}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ["hasMeId", "kycLevel", "kycVerified"]);
    assert.doesNotMatch(JSON.stringify(body), /did:fixture|[\w]*nullifier/i);
    assert.equal(body.kycVerified, true);
    assert.equal(typeof body.kycLevel, "string");
    await t.test("unverified caller cannot read address-specific KYC status", { todo: "Known privacy gap" }, () => {
      assert.ok([401, 403].includes(res.status));
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("legacy metadata client drops deployment scope", async (t) => {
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
          return Promise.resolve(columns?.includes("deployment")
            ? { error: { message: "deployment column missing" } } : { data: [], error: null }).then(resolve);
        },
        async maybeSingle() {
          reads.push({ table, filters });
          return { data: sharedRow, error: null };
        },
      };
      return q;
    },
  };
  const real = supabaseStore({ client, deploymentId: "synthetic-real" });
  const demo = supabaseStore({ client, deploymentId: "synthetic-demo" });
  await real.getEventMeta(1);
  await demo.getEventMeta(1);
  assert.deepEqual(reads, Array.from({ length: 2 }, () => ({
    table: "events_meta", filters: [["event_id", 1]],
  })));
  await t.test("legacy reads remain scoped to the selected deployment", { todo: "Known compatibility gap" }, () => {
    assert.ok(reads.every(({ filters }) => filters.some(([name]) => name === "deployment")));
  });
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
