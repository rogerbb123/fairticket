// 用 ai/.venv 的 Python 執行指令（跨平台）
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
function pythonPath() {
  const win = path.join(ROOT, "ai", ".venv", "Scripts", "python.exe");
  const nix = path.join(ROOT, "ai", ".venv", "bin", "python");
  if (fs.existsSync(win)) return win;
  if (fs.existsSync(nix)) return nix;
  throw new Error("找不到 ai/.venv，請先執行 npm run setup");
}

module.exports = { pythonPath };

if (require.main === module) {
  // Windows 主控台預設 cp950，輸出 ✓ 等字元或導向檔案時會當掉或亂碼（同 dev.js）
  const env = { ...process.env, PYTHONIOENCODING: "utf-8" };
  const r = spawnSync(pythonPath(), process.argv.slice(2), { cwd: path.join(ROOT, "ai"), stdio: "inherit", env });
  process.exit(r.status ?? 1);
}
