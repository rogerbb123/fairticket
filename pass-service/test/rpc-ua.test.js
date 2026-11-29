// ME 測試網的 HTTPS 閘道（beta-hub-8545.explorer-testnet.me）會擋沒有 User-Agent 的請求，回 403。
// ethers 在 Node 預設不帶 User-Agent，所以 createChain 的 provider 要自己帶（2026-11-28 實測）。
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createChain } = require("../src/chain");

test("createChain 送出的 RPC 請求帶 User-Agent（沒帶會被 ME 測試網 HTTPS 閘道擋下）", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers["user-agent"]);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id } = JSON.parse(body);
      if (!req.headers["user-agent"]) { res.writeHead(403); return res.end("403 Forbidden"); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x190" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const chain = createChain({ rpcUrl: `http://127.0.0.1:${server.address().port}`, abi: [] });
    assert.strictEqual(await chain.chainId(), 400);
    assert.ok(seen.length > 0 && seen.every(Boolean), "每個請求都要有 User-Agent");
    chain.provider.destroy();
  } finally {
    server.close();
  }
});
