// 紅隊演練整合測試（DM-3）：在獨立的 Hardhat 節點上用真交易跑完「演練 → 服務關掉 → 開獎 → 新實例接手處理」。
// 需要合約已編譯（npm test 會先跑合約測試）；沒有 artifacts 時略過。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { ethers } = require("ethers");
const { createApp } = require("../src/app");
const { createChain } = require("../src/chain");
const { mockIdentity } = require("../src/identity");
const { memoryStore } = require("../src/store");
const { crewKey } = require("../src/sybil");

const CONTRACTS = path.join(__dirname, "..", "..", "contracts");
const ARTIFACTS = path.join(CONTRACTS, "artifacts", "contracts");
const art = (n) => JSON.parse(fs.readFileSync(path.join(ARTIFACTS, `${n}.sol`, `${n}.json`), "utf8"));
const hasArtifacts = ["FairTicket", "FairTicketSales", "FairTicketRelay"].every((n) => fs.existsSync(path.join(ARTIFACTS, `${n}.sol`, `${n}.json`)));
const MNEMONIC = "test test test test test test test test test test test junk"; // Hardhat 公開測試助記詞，只用在這條測試鏈
const SIGNER_KEY = ethers.id("FairTicket sybil-chain test signer");
const DEPLOYMENT = "sybil-chain-test";

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function startNode() {
  const port = await freePort();
  const cli = require.resolve("hardhat/internal/cli/cli.js", { paths: [CONTRACTS] });
  const proc = spawn(process.execPath, [cli, "node", "--port", String(port)], { cwd: CONTRACTS, stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (res.ok) return { url, proc };
    } catch {
      /* 還沒起來 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  proc.kill();
  throw new Error("Hardhat 節點沒有啟動");
}

const parse = (c, rc, name) => rc.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter((x) => x?.name === name);

test("紅隊演練：真交易演練、服務重開後依手法自動處理、多票區抽選", { skip: !hasArtifacts && "合約尚未編譯", timeout: 240_000 }, async () => {
  const { url, proc } = await startNode();
  const servers = [];
  try {
    const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true });
    const acct = (i) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
    const travel = async (sec) => { await provider.send("evm_increaseTime", [sec]); await provider.send("evm_mine", []); };

    // 部署（與 contracts/lib/deploy.js 相同的三個合約，ABI 依同樣規則合併）
    const deployer = new ethers.NonceManager(acct(0));
    const deploy = async (n, args) => { const a = art(n); const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy(...args); await c.waitForDeployment(); return c; };
    const relay = await deploy("FairTicketRelay", []);
    const sales = await deploy("FairTicketSales", [await relay.getAddress()]);
    const core = await deploy("FairTicket", [await deployer.getAddress(), new ethers.Wallet(SIGNER_KEY).address, await sales.getAddress()]);
    const { mergeAbi } = require(path.join(CONTRACTS, "lib", "deploy.js"));
    const abi = mergeAbi(art("FairTicket").abi, art("FairTicketSales").abi, art("FairTicketRelay").abi);
    const address = await core.getAddress();
    const organizer = acct(1);
    const ft = new ethers.Contract(address, abi, new ethers.NonceManager(organizer));

    const now = (await provider.getBlock("latest")).timestamp;
    const P = ethers.parseEther("0.01");
    const plans = [
      { tactic: "baseline", zones: [{ price: P, supply: 3, accessible: false }] },
      { tactic: "offchain_mules", zones: [{ price: P, supply: 3, accessible: false }] },
      { tactic: "sweep_ring", zones: [{ price: P, supply: 3, accessible: false }] },
      { tactic: "exchange_noise", zones: [{ price: P * 2n, supply: 3, accessible: false }, { price: P, supply: 5, accessible: false }] }, // 多票區抽選
    ];
    for (const plan of plans) {
      plan.seed = ethers.hexlify(ethers.randomBytes(32));
      const params = { mode: 0, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 0, regStart: now + 5, regEnd: now + 3600, startTime: now + 86400, revealDeadline: now + 7200 };
      const rc = await (await ft.createEvent(params, plan.zones, ethers.keccak256(plan.seed))).wait();
      plan.id = Number(parse(ft, rc, "EventCreated")[0].args.eventId);
    }
    await travel(10);

    const crewFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ft-sybil-chain-")), "sybil-crews.json");
    function startService() {
      const cfg = { corsOrigins: ["*"], passSignerKey: SIGNER_KEY, secretSalt: "sybil-chain", contractAddress: address, abi, demoTools: true, sybilCrewFile: crewFile, deploymentId: DEPLOYMENT, sybilPollMs: 300 };
      const app = createApp({
        cfg, identity: mockIdentity({ defaultKyc: true }), store: memoryStore({}),
        chain: createChain({ rpcUrl: url, contractAddress: address, abi }),
        sponsor: new ethers.NonceManager(acct(19)), log: { info() {}, warn() {} },
      });
      const server = app.listen(0);
      servers.push(server);
      return { app, server, base: `http://127.0.0.1:${server.address().port}` };
    }
    async function drill(base, eventId, tactic, count = 5) {
      const ts = Math.floor(Date.now() / 1000);
      const sig = await organizer.signMessage(`FairTicket 紅隊演練\n活動:${eventId}\n時間:${ts}`);
      const res = await fetch(`${base}/v1/demo/sybils/${eventId}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ft-address": organizer.address, "x-ft-timestamp": String(ts), "x-ft-signature": sig },
        body: JSON.stringify({ tactic, count }),
      });
      return { status: res.status, body: await res.json() };
    }

    // ── 第一個服務實例：演練 ──
    const first = startService();
    for (const plan of plans) {
      const r = await drill(first.base, plan.id, plan.tactic);
      assert.equal(r.status, 200, `${plan.tactic}：${JSON.stringify(r.body)}`);
      assert.equal(r.body.drill.state, "waiting");
    }
    const swap = await drill(first.base, plans[0].id, "slow_ring");
    assert.equal(swap.status, 409);
    assert.equal(swap.body.error.code, "SYBIL_TACTIC_USED");
    const more = await drill(first.base, plans[0].id, "baseline", 3);
    assert.equal(more.status, 200);
    assert.equal(more.body.drill.count, 8);
    const progress = (await (await fetch(`${first.base}/v1/demo/sybils/${plans[2].id}`)).json()).drill;
    assert.ok(progress.collector);
    assert.equal(progress.eventStatus, 1); // 還沒處理完時附上鏈上狀態（1＝登記中），別的分頁靠它得知已經開獎

    // 多票區抽選：人頭都登記票區 0（第一志願 0、不選第二志願），付票區 0 的票價
    const regs = await ft.queryFilter(ft.filters.Registered(plans[3].id));
    assert.equal(regs.length, 5);
    assert.ok(regs.every((l) => Number(l.args.pref1) === 0 && Number(l.args.pref2) === 255));

    // 服務關掉（記憶體裡的東西全沒了），然後開獎
    first.app.locals.stopSybilWatcher();
    first.server.close();
    await travel(3700);
    for (const plan of plans) await (await ft.closeRegistration(plan.id)).wait();
    await provider.send("hardhat_mine", ["0x8"]);
    for (const plan of plans) {
      await (await ft.revealSeed(plan.id, plan.seed)).wait();
      await (await ft.draw(plan.id, 100)).wait();
      assert.equal(Number(await ft.statusOf(plan.id)), 4);
    }

    // ── 第二個服務實例：從存檔接手 ──
    const second = startService();
    assert.equal((await drill(second.base, plans[1].id, "offchain_mules")).status, 400); // 開獎後不能再加人頭
    const t0 = Date.now();
    let drills;
    while (Date.now() - t0 < 120_000) {
      drills = await Promise.all(plans.map(async (p) => (await (await fetch(`${second.base}/v1/demo/sybils/${p.id}`)).json()).drill));
      if (drills.every((d) => d.state === "done")) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    second.app.locals.stopSybilWatcher();
    for (const d of drills) {
      assert.equal(d.state, "done", JSON.stringify(d));
      assert.equal(d.won, 3, JSON.stringify(d));
      assert.equal(d.done, 3, JSON.stringify(d));
      assert.equal(d.failed, 0, JSON.stringify(d));
    }

    // 鏈上結果：共同金主只領票；0 元轉讓的票在推導出的買家手上；釋出的票已不在原本的人頭手上
    const crews = JSON.parse(fs.readFileSync(crewFile, "utf8"));
    assert.ok(!JSON.stringify(crews).includes(SIGNER_KEY.slice(2)), "名單不能含簽章金鑰");
    for (const plan of plans) {
      for (const m of crews.events[plan.id].members.filter((x) => x.stage === "done")) {
        const owner = (await ft.ownerOf(m.tokenId)).toLowerCase();
        if (plan.tactic === "baseline") assert.equal(owner, m.address.toLowerCase());
        if (plan.tactic === "offchain_mules") assert.equal(owner, new ethers.Wallet(crewKey(SIGNER_KEY, DEPLOYMENT, plan.id, "buyer", m.i)).address.toLowerCase());
        if (plan.tactic === "sweep_ring" || plan.tactic === "exchange_noise") assert.notEqual(owner, m.address.toLowerCase());
      }
    }
  } finally {
    servers.forEach((s) => s.close());
    proc.kill();
  }
});
