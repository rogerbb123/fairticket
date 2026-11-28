const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { stripVTControlCharacters } = require("node:util");
const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const root = path.resolve(__dirname, "..");
const host = "127.0.0.1";

// A fresh runtime contains source and dependencies, but never workspace .env files.
function packageRuntime(runtime, packageName, entries, revision) {
  const source = path.join(root, packageName);
  const target = path.join(runtime, packageName);
  fs.mkdirSync(target, { recursive: true });
  if (!revision) {
    for (const entry of entries) fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
  } else {
    const digest = spawnSync("git", ["diff", "--quiet", "HEAD", revision, "--", packageName + "/package-lock.json"], { cwd: root });
    assert.equal(digest.status, 0, "Cannot reuse installed dependencies with a different lockfile: " + packageName);
  }
  fs.symlinkSync(path.join(source, "node_modules"), path.join(target, "node_modules"), "junction");
  return target;
}

async function availablePort(preferred, used) {
  for (const port of [preferred, 0]) {
    const chosen = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", (error) => error.code === "EADDRINUSE" ? resolve(null) : reject(error));
      server.listen(port, host, () => {
        const actual = server.address().port;
        server.close(() => resolve(actual));
      });
    });
    if (chosen && !used.has(chosen)) {
      used.add(chosen);
      return chosen;
    }
  }
  return availablePort(0, used);
}

async function deploy(runtime, rpcUrl) {
  const endpoint = new URL(rpcUrl);
  assert.ok(endpoint.protocol === "http:" && endpoint.hostname === host && endpoint.port && endpoint.origin === rpcUrl);
  const fromContracts = createRequire(path.join(runtime, "contracts", "package.json"));
  const hre = fromContracts("hardhat");
  const { deployFairTicket } = fromContracts("./lib/deploy");
  const network = await hre.ethers.provider.getNetwork();
  assert.equal(network.chainId, 31337n);
  assert.equal(hre.network.config.url, rpcUrl);
  const [admin, organizer, , fanA, fanB, fanC, fanD] = await hre.ethers.getSigners();
  const passSigner = new hre.ethers.Wallet(process.env.PASS_SIGNER_KEY).address;
  const { core, abi, salesAddress, relayAddress } = await deployFairTicket(hre, admin.address, passSigner, admin);
  const address = await core.getAddress();
  const receipt = await core.deploymentTransaction().wait();
  const out = path.join(runtime, "deployments");
  fs.mkdirSync(out);
  const write = (file, value) => fs.writeFileSync(path.join(out, file), JSON.stringify(value, null, 2), { flag: "wx" });
  write("localhost.json", {
    address, network: "localhost", chainId: 31337, deployBlock: receipt.blockNumber,
    sales: salesAddress, relay: relayAddress,
    deploymentId: `31337:${address.toLowerCase()}:${receipt.blockHash.slice(2, 10)}`,
  });
  write("FairTicket.abi.json", abi);
  write("mock-identities.json", Object.fromEntries([organizer, fanA, fanB, fanC, fanD].map((wallet, index) => [
    wallet.address.toLowerCase(), { did: `did:fixture:browser-e2e:${index}`, hasMeId: true, kyc: true },
  ])));
  console.log(`Local FairTicket deployed at ${address}`);
}

function extractRevision(revision, runtime) {
  assert.match(revision, /^[a-f0-9]{40}$/, "Supply a full Git commit SHA");
  const archive = path.join(runtime, "source.tar");
  const paths = ["contracts/package.json", "contracts/hardhat.config.js", "contracts/contracts", "contracts/lib",
    "pass-service/package.json", "pass-service/src", "web/package.json", "web/vite.config.js",
    "web/index.html", "web/src", "web/public"];
  const snapshot = spawnSync("git", ["archive", "--format=tar", "--output=" + archive, revision, "--", ...paths], { cwd: root, encoding: "utf8" });
  assert.equal(snapshot.status, 0, snapshot.stderr || snapshot.error?.message);
  const unpack = spawnSync("tar", ["-xf", archive, "-C", runtime], { encoding: "utf8" });
  assert.equal(unpack.status, 0, unpack.stderr || unpack.error?.message);
  fs.unlinkSync(archive);
}

async function main() {
  const [mode, revision, extra] = process.argv.slice(2);
  assert.ok(mode === undefined || (mode === "--pass-v2-revision" && revision && extra === undefined),
    "Usage: node scripts/e2e-browser-local.js [--pass-v2-revision <commit SHA>]");
  for (const name of ["contracts", "pass-service", "web"]) {
    assert.ok(fs.existsSync(path.join(root, name, "node_modules")), `Run npm ci in ${name} first`);
  }
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "fairticket-browser-e2e-"));
  const runtime = path.join(run, "runtime");
  const logs = path.join(run, "artifacts");
  fs.mkdirSync(logs);
  console.log(`E2E artifacts: ${logs}`);
  const children = [];
  // Deliberately omit inherited env configuration, keys, and service URLs.
  const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA)$/i.test(key)));
  function start(name, args, cwd, env) {
    const child = spawn(process.execPath, args, { cwd, env: { ...systemEnv, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const file = path.join(logs, `${name}.log`);
    const state = { name, child, file, output: "", result: null };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        fs.appendFileSync(file, chunk);
        state.output = (state.output + chunk).slice(-16000);
        if (name === "playwright") process.stdout.write(chunk);
      });
    }
    state.done = new Promise((resolve) => {
      child.once("error", (error) => { state.result = error.message; resolve(state.result); });
      child.once("close", (code, signal) => { state.result = code ?? signal; resolve(state.result); });
    });
    children.push(state);
    return state;
  }
  async function ready(state, probe, timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (state.result !== null) throw new Error(`${state.name} stopped (${state.result}); see ${state.file}`);
      if (await probe()) return;
      await delay(200);
    }
    throw new Error(`${state.name} readiness timed out; see ${state.file}`);
  }
  async function json(url, options) {
    try {
      const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(2000) });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
  const stop = () => {
    for (const state of [...children].reverse()) {
      if (state.result === null) state.child.kill();
    }
  };
  const interrupt = () => { process.exitCode = 130; stop(); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const used = new Set();
    const rpcPort = await availablePort(18545, used);
    const passPort = await availablePort(18787, used);
    const webPort = await availablePort(15173, used);
    const rpcUrl = `http://${host}:${rpcPort}`;
    const passUrl = `http://${host}:${passPort}`;
    const webUrl = `http://${host}:${webPort}`;
    if (revision) {
      fs.mkdirSync(runtime);
      extractRevision(revision, runtime);
      console.log("Application revision: " + revision);
    }
    const contracts = packageRuntime(runtime, "contracts", ["package.json", "hardhat.config.js", "contracts", "lib"], revision);
    const pass = packageRuntime(runtime, "pass-service", ["package.json", "src"], revision);
    const web = packageRuntime(runtime, "web", ["package.json", "vite.config.js", "index.html", "src", "public"], revision);
    fs.writeFileSync(path.join(contracts, "hardhat.e2e.config.cjs"), `
      const base = require("./hardhat.config");
      module.exports = { ...base, networks: {
        hardhat: { chainId: 31337 },
        localhost: { url: ${JSON.stringify(rpcUrl)}, chainId: 31337 },
      } };
    `);
    fs.writeFileSync(path.join(web, "vite.e2e.config.mjs"), `
      import config from "./vite.config.js";
      export default { ...config, cacheDir: ".vite-e2e", server: { ...config.server,
        proxy: { "/pass": config.server.proxy["/pass"] },
      } };
    `);

    const env = { FT_SKIP_DOTENV: "1", FT_NETWORK: "localhost", IDENTITY_MODE: "mock", MOCK_DEFAULT_KYC: "false",
      DEPLOY_DIR: path.join(runtime, "deployments"), PASS_HOST: host, PASS_SERVICE_PORT: String(passPort),
      ME_EVM_RPC_URL_LOCAL: rpcUrl, CORS_ORIGINS: webUrl, KEEPER: "off", RELAY: "off", DEV_HEARTBEAT: "off",
      // Several isolated browser contexts share one loopback IP in the suite.
      RPC_RATE_PER_MIN: "6000",
      SECRET_SALT: randomBytes(32).toString("hex"), PASS_SIGNER_KEY: "0x" + randomBytes(32).toString("hex") };
    const hhCli = path.join(contracts, "node_modules", "hardhat", "internal", "cli", "cli.js");
    const hhConfig = path.join(contracts, "hardhat.e2e.config.cjs");
    const hardhat = start("hardhat", [hhCli, "--config", hhConfig, "node", "--hostname", host, "--port", String(rpcPort)], contracts, env);
    await ready(hardhat, async () => hardhat.output.includes("Started HTTP and WebSocket") &&
      (await json(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }))?.result === "0x7a69");
    console.log(`Hardhat ready: ${rpcUrl} (31337)`);

    const compile = start("compile", [hhCli, "--config", hhConfig, "compile"], contracts, env);
    assert.equal(await compile.done, 0, `Compilation failed; see ${compile.file}`);
    const fixture = start("deploy", [__filename, "--fixture", runtime, rpcUrl], contracts, {
      ...env, HARDHAT_CONFIG: hhConfig, HARDHAT_NETWORK: "localhost",
    });
    assert.equal(await fixture.done, 0, `Local deployment failed; see ${fixture.file}`);
    console.log("Local contracts compiled and deployed");

    const service = start("pass", ["src/server.js"], pass, env);
    const record = JSON.parse(fs.readFileSync(path.join(env.DEPLOY_DIR, "localhost.json"), "utf8"));
    await ready(service, async () => {
      if (!service.output.includes("FairTicket 身分驗證服務")) return false;
      const health = await json(passUrl + "/v1/health");
      return health?.ok && health.chainId === 31337 && health.identityMode === "mock" &&
        health.store === "memory" && health.contract === record.address;
    });
    console.log(`Pass Service ready: ${passUrl} (mock identity, memory store)`);
    const vite = start("vite", ["node_modules/vite/bin/vite.js", "--config", "vite.e2e.config.mjs",
      "--host", host, "--port", String(webPort), "--strictPort"], web, env);
    await ready(vite, async () => stripVTControlCharacters(vite.output).includes(webUrl) &&
      (await json(webUrl + "/pass/v1/config"))?.deploymentId === record.deploymentId);
    console.log(`Vite ready: ${webUrl}`);
    const test = start("playwright", ["--test", "test/e2e/lottery.spec.mjs"], path.join(root, "web"),
      { FT_E2E_WEB_URL: webUrl, FT_E2E_RPC_URL: rpcUrl, FT_E2E_ARTIFACTS: logs, FT_E2E_EXPECT_PASS_V2: revision ? "1" : "0" });
    assert.equal(await test.done, 0, `Browser E2E failed; see ${logs}`);
  } finally {
    stop();
    await Promise.all(children.map(({ done }) => done));
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (fs.existsSync(runtime)) fs.rmSync(runtime, { recursive: true, force: true, maxRetries: 3 });
  }
}

const task = process.argv[2] === "--fixture" ? deploy(process.argv[3], process.argv[4]) : main();
task.catch((error) => {
  console.error(error.message);
  process.exitCode ||= 1;
});
