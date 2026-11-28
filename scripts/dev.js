// 一鍵啟動本機 demo：npm run dev
// 本機鏈 → 部署合約 → 種子資料 → 身分驗證服務 → AI 服務 → 網頁
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { pythonPath } = require("./run-py");

const ROOT = path.join(__dirname, "..");
const isWin = process.platform === "win32";
const children = [];
// --https（npm run dev:phone）：網頁改用自簽 HTTPS，手機才能開相機掃碼
const HTTPS = process.argv.includes("--https");
const os = require("os");
function lanUrls(proto) {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => `${proto}://${i.address}:5173`);
}

function start(name, cmd, args, cwd, env = {}, { quiet = false } = {}) {
  // quiet：本機鏈每筆 RPC 都會印 log，直接丟棄 stdout，避免輸出量拖慢 demo
  const p = spawn(cmd, args, { cwd, shell: isWin, env: { ...process.env, ...env }, stdio: ["ignore", quiet ? "ignore" : "pipe", "pipe"] });
  const tag = `[${name}]`.padEnd(8);
  const out = (buf) => buf.toString().split(/\r?\n/).filter(Boolean).forEach((l) => console.log(`${tag} ${l}`));
  p.stdout?.on("data", out);
  p.stderr.on("data", out);
  p.on("exit", (code) => console.log(`${tag} 結束（${code}）`));
  children.push(p);
  return p;
}

// 非同步執行：spawnSync 會卡住事件迴圈，讓其他子程序的輸出管線塞住
// output：這個步驟最後寫出的檔案。Node 24 在 Windows 偶爾會在程式「做完、正要結束」時當掉
// （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)），結束碼不是 0；
// 這時只要檔案是這次剛寫出來的，就當作成功繼續。
function runStep(title, cmd, args, cwd, output) {
  console.log(`\n▶ ${title}`);
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: "inherit", shell: isWin });
    p.on("exit", (code) => {
      if (code === 0) return resolve();
      let fresh = false;
      try {
        fresh = !!output && fs.statSync(output).mtimeMs >= t0;
      } catch {
        /* 檔案不存在 */
      }
      if (!fresh) return reject(new Error(`${title} 失敗`));
      console.log(`  （${title}已完成；結束時 Node 異常退出，可忽略）`);
      resolve();
    });
  });
}

async function waitForRpc(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (res.ok) return;
    } catch {
      /* 尚未啟動 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("本機鏈沒有啟動");
}

function shutdown() {
  for (const p of children) {
    if (isWin) spawnSync("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore" });
    else p.kill("SIGTERM");
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

(async () => {
  const contracts = path.join(ROOT, "contracts");
  start("chain", "npx", ["hardhat", "node"], contracts, {}, { quiet: true });
  await waitForRpc("http://127.0.0.1:8545");
  const dep = (f) => path.join(ROOT, "deployments", f);
  await runStep("部署合約", "npx", ["hardhat", "run", "scripts/deploy.js", "--network", "localhost"], contracts, dep("localhost.json"));
  // sim-truth 在種子腳本的最後才寫
  await runStep("寫入 demo 種子資料（約 10 秒）", "npx", ["hardhat", "run", "scripts/seed-demo.js", "--network", "localhost"], contracts, dep("sim-truth.localhost.json"));

  // 本機 demo 一律用本機鏈與模擬身分；.env 裡測試網用的 keeper 私鑰在本機鏈上沒有錢，改用 Hardhat 測試帳號 #19（留空字串，dotenv 不會覆蓋）
  const env = { FT_NETWORK: "localhost", IDENTITY_MODE: process.env.IDENTITY_MODE_LOCAL || "mock", KEEPER_KEY: "" };
  start("pass", "node", ["src/server.js"], path.join(ROOT, "pass-service"), env);
  // 平台錢包（Hardhat #19）負責發測試幣與紅隊演練的「交易所入金」，跟測試網體驗模式一樣當作交易所，不當成集團金主
  start("ai", pythonPath(), ["-m", "uvicorn", "fairticket_ai.api:app", "--port", "8100"], path.join(ROOT, "ai"),
    { ...env, KNOWN_EXCHANGE_WALLETS: "0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199", PYTHONIOENCODING: "utf-8" }); // Windows 主控台預設 cp950，中文日誌會亂碼
  start("web", "npx", ["vite", "--port", "5173"], path.join(ROOT, "web"), HTTPS ? { FT_HTTPS: "1" } : {});

  const proto = HTTPS ? "https" : "http";
  console.log(`\n✓ FairTicket 已啟動：${proto}://localhost:5173`);
  if (HTTPS) {
    console.log(`  手機（同一個 Wi-Fi）：${lanUrls(proto).join("、") || "找不到區網位址"}`);
    console.log("  第一次開啟會出現「連線不安全」警告（自簽憑證），選「繼續前往」即可；驗票頁就能使用相機。");
    // 公開 IP（學校、部分宿舍網路）沒有 NAT 保護：對區網開放等於對整個網際網路開放
    const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
    const pub = lanUrls(proto).map((u) => u.split("//")[1].split(":")[0]).filter((ip) => !isPrivate(ip));
    if (pub.length) {
      console.log(`\n  ⚠ 這台電腦是公開 IP（${pub.join("、")}），網頁現在對整個網際網路開放！`);
      console.log("    請改用手機熱點或家裡的 Wi-Fi，測完立刻按 Ctrl+C；Windows 問是否允許 Node.js 連網時請按「取消」。");
    }
  }
  console.log("  右上角「選擇帳號」可切換粉絲、主辦方（學生會）、驗票人員與紅隊帳號。按 Ctrl+C 結束。\n");
})().catch((e) => {
  console.error(e.message);
  shutdown();
});
