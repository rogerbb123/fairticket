// 一次安裝所有模組：npm run setup
const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const isWin = process.platform === "win32";

function run(cmd, args, cwd) {
  console.log(`\n▶ ${path.relative(ROOT, cwd) || "."}: ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: isWin });
  if (r.status !== 0) throw new Error(`${cmd} 失敗（${r.status}）`);
}

// 1. .env：不存在就從 .env.example 建立，並產生本機用的簽章私鑰與鹽值
const envPath = path.join(ROOT, ".env");
if (!fs.existsSync(envPath)) {
  let env = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  const key = "0x" + crypto.randomBytes(32).toString("hex");
  const salt = "0x" + crypto.randomBytes(32).toString("hex");
  env = env.replace(/^PASS_SIGNER_KEY=.*$/m, `PASS_SIGNER_KEY=${key}`).replace(/^SECRET_SALT=.*$/m, `SECRET_SALT=${salt}`);
  fs.writeFileSync(envPath, env);
  console.log("已建立 .env（含隨機產生的本機簽章私鑰與鹽值）");
}

// 2. Node 模組
run("npm", ["install"], ROOT);
for (const dir of ["contracts", "pass-service", "web"]) run("npm", ["install"], path.join(ROOT, dir));

// 3. Python 虛擬環境
const ai = path.join(ROOT, "ai");
const venvPy = isWin ? path.join(ai, ".venv", "Scripts", "python.exe") : path.join(ai, ".venv", "bin", "python");
if (!fs.existsSync(venvPy)) run(isWin ? "python" : "python3", ["-m", "venv", ".venv"], ai);
run(venvPy, ["-m", "pip", "install", "-q", "-r", "requirements.txt"], ai);

// 4. 編譯合約、產生模擬情境
run("npx", ["hardhat", "compile"], path.join(ROOT, "contracts"));
if (!fs.existsSync(path.join(ai, "data", "scenario.json"))) run(venvPy, ["-m", "fairticket_ai.simulate"], ai);

console.log("\n✓ 安裝完成。執行 npm run dev 啟動本機 demo。");
