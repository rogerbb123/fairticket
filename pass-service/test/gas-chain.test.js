// 平台錢包的交易多留手續費額度（gas.js）：在獨立的 Hardhat 節點上用真交易跑自動結算（同一批 3 筆訂單）與代付釋出，
// 確認交易成功、送出的額度 ≥ 實際用量 × 1.4。需要合約已編譯；沒有 artifacts 時略過。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { ethers } = require("ethers");
const { createKeeper } = require("../src/keeper");
const { createRelayer } = require("../src/relay");
const { computeNullifier, signPass, saltToBytes32 } = require("../src/signing");
const relaySigning = require("../../contracts/lib/relay");

const CONTRACTS = path.join(__dirname, "..", "..", "contracts");
const ARTIFACTS = path.join(CONTRACTS, "artifacts", "contracts");
const art = (n) => JSON.parse(fs.readFileSync(path.join(ARTIFACTS, `${n}.sol`, `${n}.json`), "utf8"));
const hasArtifacts = ["FairTicket", "FairTicketSales", "FairTicketRelay"].every((n) => fs.existsSync(path.join(ARTIFACTS, `${n}.sol`, `${n}.json`)));
const MNEMONIC = "test test test test test test test test test test test junk"; // Hardhat 公開測試助記詞，只用在這條測試鏈
const SIGNER_KEY = ethers.id("FairTicket gas-chain test signer");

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

test("自動結算與代付：真交易成功，手續費額度多留 50%", { skip: !hasArtifacts && "合約尚未編譯", timeout: 120_000 }, async () => {
  const { url, proc } = await startNode();
  try {
    const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true, cacheTimeout: -1 });
    const acct = (i) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
    const travel = async (sec) => { await provider.send("evm_increaseTime", [sec]); await provider.send("evm_mine", []); };

    const deployer = new ethers.NonceManager(acct(0));
    const deploy = async (n, args) => { const a = art(n); const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy(...args); await c.waitForDeployment(); return c; };
    const relay = await deploy("FairTicketRelay", []);
    const sales = await deploy("FairTicketSales", [await relay.getAddress()]);
    const core = await deploy("FairTicket", [await deployer.getAddress(), new ethers.Wallet(SIGNER_KEY).address, await sales.getAddress()]);
    const { mergeAbi } = require(path.join(CONTRACTS, "lib", "deploy.js"));
    const abi = mergeAbi(art("FairTicket").abi, art("FairTicketSales").abi, art("FairTicketRelay").abi);
    const address = await core.getAddress();
    const ft = new ethers.Contract(address, abi, provider);
    const chainId = Number((await provider.getNetwork()).chainId);

    // 分批搶購：1 個票區 3 張，每批 5 秒
    const P = ethers.parseEther("0.01");
    const now = (await provider.getBlock("latest")).timestamp;
    const params = { mode: 1, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: 5, regStart: now + 5, regEnd: now + 3600, startTime: now + 86400, revealDeadline: 0 };
    await (await ft.connect(acct(1)).createEvent(params, [{ price: P, supply: 3, accessible: false }], ethers.ZeroHash)).wait();
    await travel(10);

    // 同一批 3 筆訂單（ME 測試網就是這種情況下估計值不夠）
    const passSigner = new ethers.Wallet(SIGNER_KEY);
    const salt = saltToBytes32("gas-chain");
    const fans = [2, 3, 4].map(acct);
    for (const [i, f] of fans.entries()) {
      const nullifier = computeNullifier(salt, `did:test:${i}`, 1);
      const expiry = (await provider.getBlock("latest")).timestamp + 600;
      const pass = await signPass(passSigner, { wallet: f.address, nullifier, eventId: 1, expiry, chainId, contract: address });
      await (await ft.connect(f).order(1, 0, 1, nullifier, expiry, pass, { value: P })).wait();
    }
    await travel(10);

    const platform = new ethers.NonceManager(acct(19));
    const keeper = createKeeper({ provider, contractAddress: address, abi, wallet: acct(19), signer: platform, log: { info() {}, warn(m) { throw new Error(m); } } });
    const before = await provider.getBlockNumber();
    // 實際的 keeper 每 3 秒一輪：批次要先錨定、下一個區塊才能結算，這裡跑幾輪、每輪之間出一個區塊
    let tickets = [];
    for (let i = 0; i < 8 && tickets.length < 3; i++) {
      await keeper.tick();
      await provider.send("evm_mine", []);
      tickets = (await ft.getTickets(0, 100)).filter((t) => Number(t.eventId) === 1);
    }
    assert.equal(tickets.length, 3, "自動結算後應有 3 張票");

    // 檢查平台錢包送出的交易：額度 ≥ 實際用量 × 1.4（沒有多留時兩者幾乎相等）
    const padded = async (fromBlock) => {
      const out = [];
      for (let b = fromBlock + 1; b <= (await provider.getBlockNumber()); b++) {
        for (const h of (await provider.getBlock(b)).transactions) {
          const tx = await provider.getTransaction(h);
          if (tx.from !== acct(19).address) continue;
          const rc = await provider.getTransactionReceipt(h);
          out.push({ ok: rc.status === 1, ratio: Number(tx.gasLimit) / Number(rc.gasUsed) });
        }
      }
      return out;
    };
    const settled = await padded(before);
    assert.ok(settled.length >= 1 && settled.every((x) => x.ok && x.ratio >= 1.4), JSON.stringify(settled));

    // 代付：持票人只簽名，平台錢包送出釋出（kind 3）
    const holder = fans.find((f) => tickets.some((t) => t.owner === f.address));
    const t = tickets.find((x) => x.owner === holder.address);
    const action = relaySigning.makeAction(relaySigning.KIND.release, { a: t.tokenId, nonce: await ft.sigNonces(holder.address), deadline: (await provider.getBlock("latest")).timestamp + 600 });
    const sig = await relaySigning.signAction(holder, { chainId, contract: address }, action);
    const relayer = createRelayer({ signer: platform, contractAddress: address, abi });
    const mid = await provider.getBlockNumber();
    await relayer.execute(action, sig);
    assert.equal((await ft.tickets(t.tokenId)).inPool, true, "代付釋出後票應在候補池");
    const relayed = await padded(mid);
    assert.ok(relayed.length === 1 && relayed[0].ok && relayed[0].ratio >= 1.4, JSON.stringify(relayed));
  } finally {
    proc.kill();
  }
});
