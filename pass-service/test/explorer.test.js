// ME 區塊瀏覽器連結（2026-11-24）：瀏覽器只認外層交易編號，/v1/explorer/tx/:hash 查出後轉址；
// 網頁 web/src/lib/explorer.js 的 me1 位址轉換要和 src/bech32.js 一致。
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
const { pathToFileURL } = require("url");
const { Wallet } = require("ethers");
const { createApp } = require("../src/app");
const { mockIdentity } = require("../src/identity");
const { memoryStore } = require("../src/store");
const { hexToMe } = require("../src/bech32");
const { cosmosTxHash } = require("../src/explorer");

const EXPLORER = "https://www.explorer-testnet.me";
const REST = "http://hub.test";
const EVM = "0x" + "ab".repeat(32);
const OTHER = "0x" + "cd".repeat(32);
const TX_A = Buffer.from("tx-a").toString("base64");
const TX_B = Buffer.from("tx-b").toString("base64");
const sha = (b64) => crypto.createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").toUpperCase();

function setup({ blockTxs, explorerUrl = EXPLORER, receipt = { blockNumber: 123 } } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/blocks/123")) return new Response(JSON.stringify({ block: { data: { txs: blockTxs } } }));
    const h = url.split("/txs/")[1];
    const evm = h === sha(TX_B) ? EVM : OTHER; // 第二筆才是要找的交易
    return new Response(JSON.stringify({ tx_response: { events: [{ type: "ethereum_tx", attributes: [{ key: "ethereumTxHash", value: evm }] }] } }));
  };
  const chain = {
    chainId: async () => 400,
    latestBlock: async () => ({ number: 200, timestamp: 1000 }),
    provider: { getTransactionReceipt: async () => receipt },
  };
  const cfg = { corsOrigins: ["*"], passSignerKey: Wallet.createRandom().privateKey, secretSalt: "s", contractAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3", explorerUrl, meHubRestUrl: REST };
  const app = createApp({ cfg, identity: mockIdentity({ identities: {} }), store: memoryStore({}), chain, fetchImpl, log: { info() {}, warn() {} } });
  return { app, calls };
}

async function get(app, p) {
  const server = app.listen(0);
  try {
    return await fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: "manual" });
  } finally {
    server.close();
  }
}

test("外層編號＝區塊裡交易原始位元組的 SHA-256（大寫）", () => {
  assert.equal(cosmosTxHash(TX_A), sha(TX_A));
  assert.match(cosmosTxHash(TX_A), /^[0-9A-F]{64}$/);
});

test("區塊只有一筆交易：直接轉址到外層編號的交易頁", async () => {
  const { app } = setup({ blockTxs: [TX_A] });
  const r = await get(app, `/v1/explorer/tx/${EVM}`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `${EXPLORER}/zh_TW/transactions/${sha(TX_A)}?netType=hub`);
});

test("區塊有多筆交易：依 ethereum_tx 事件的 ethereumTxHash 找到對的那一筆；第二次查走快取", async () => {
  const { app, calls } = setup({ blockTxs: [TX_A, TX_B] });
  const r = await get(app, `/v1/explorer/tx/${EVM}`);
  assert.equal(r.headers.get("location"), `${EXPLORER}/zh_TW/transactions/${sha(TX_B)}?netType=hub`);
  const n = calls.length;
  await get(app, `/v1/explorer/tx/${EVM.toUpperCase().replace("0X", "0x")}`);
  assert.equal(calls.length, n);
});

test("對不上任何一筆時退回區塊頁；還沒上鏈 404；格式錯 400；本機鏈（沒有瀏覽器）404", async () => {
  const none = setup({ blockTxs: [TX_A, TX_A] });
  assert.equal((await get(none.app, `/v1/explorer/tx/${EVM}`)).headers.get("location"), `${EXPLORER}/zh_TW/blocks/123?netType=hub`);
  assert.equal((await get(setup({ blockTxs: [TX_A], receipt: null }).app, `/v1/explorer/tx/${EVM}`)).status, 404);
  assert.equal((await get(setup({ blockTxs: [TX_A] }).app, "/v1/explorer/tx/0x1234")).status, 400);
  assert.equal((await get(setup({ blockTxs: [TX_A], explorerUrl: "" }).app, `/v1/explorer/tx/${EVM}`)).status, 404);
});

test("網頁的 me1 位址與瀏覽器連結格式", async () => {
  const web = await import(pathToFileURL(path.join(__dirname, "..", "..", "web", "src", "lib", "explorer.js")).href);
  for (let i = 0; i < 20; i++) {
    const a = Wallet.createRandom().address;
    assert.equal(web.hexToMe(a), hexToMe(a));
  }
  assert.equal(web.hexToMe("0x219920cefB4E3f39c0a784847F926dDB59756Cc6"), "me1yxvjpnhmfclnns98sjz8lyndmdvh2mxxsr437g");
  assert.equal(web.explorerAddressUrl(EXPLORER, "0x219920cefB4E3f39c0a784847F926dDB59756Cc6"), `${EXPLORER}/zh_TW/accountDetails/me1yxvjpnhmfclnns98sjz8lyndmdvh2mxxsr437g`);
  assert.equal(web.explorerAddressUrl(EXPLORER, "0xE1928373e2592cb68309a1cBCa125E2ABb9381a1", { contract: true }), `${EXPLORER}/zh_TW/accountDetails/0xE1928373e2592cb68309a1cBCa125E2ABb9381a1?isContractAddress=true`);
  assert.equal(web.explorerTxUrl(EXPLORER, "/pass", EVM), `/pass/v1/explorer/tx/${EVM}`);
  assert.equal(web.explorerTxUrl("", "/pass", EVM), null);
  assert.equal(web.explorerAddressUrl(null, "0x219920cefB4E3f39c0a784847F926dDB59756Cc6"), null);
});
