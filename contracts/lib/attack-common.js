// AI-1～AI-3：兩種鏈上重播共用的情境、通行證與風險統計。
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { computeNullifier, signPass } = require("./signing");
const ROOT = path.resolve(__dirname, "../..");
function generateScenario({ profile, mode, seed, ring, normal }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fairticket-redteam-"));
  let scenario;
  try {
    const out = path.join(tmp, "scenario.json");
    const args = [path.join(ROOT, "scripts/run-py.js"), "-m", "fairticket_ai.redteam", "--emit", profile, "--out", out, "--mode", mode, "--seed", seed];
    if (ring != null) args.push("--ring", String(ring));
    if (normal != null) args.push("--normal", String(normal));
    const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "pipe" });
    if (result.status !== 0) throw new Error("情境產生失敗，請檢查參數與 Python 環境");
    scenario = JSON.parse(fs.readFileSync(out, "utf8"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return scenario;
}
async function makeAttackPass({ signer, salt, wallet, id, eventId, ts, chainId, contract }) {
  const nullifier = computeNullifier(salt, `did:me:attack:${eventId}:${id}`, eventId);
  const expiry = ts + 300;
  return { nullifier, expiry, sig: await signPass(signer, { wallet, nullifier, eventId, expiry, chainId, contract }) };
}
  async function request(base, route, method, headers, body) {
    const res = await fetch(`${base}${route}`, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error("本機服務請求失敗");
    return res.json();
  }
function riskClient(ai, organizer, eventId) {
  async function riskRequest(method, suffix = "") {
    const now = Math.floor(Date.now() / 1000);
    return request(ai, `/v1/risk/${eventId}${suffix}`, method, {
      "x-ft-address": organizer.address, "x-ft-timestamp": String(now),
      "x-ft-signature": await organizer.signMessage(`FairTicket 風險儀表板\n活動:${eventId}\n時間:${now}`),
    });
  }
  return riskRequest;
}
// compressedRoles：照真實時間重播時，「和集團相隔很久才入金」這個前提不成立的正常角色（單人粉絲），分開列、不算誤判。
function reportRisk(result, actors, acquired, compressedRoles = []) {
  const scores = new Map(result.accounts.map((a) => [a.wallet.toLowerCase(), a]));
  if (actors.some((a) => !scores.has(a.w.address.toLowerCase()))) throw new Error("評分缺少參與者");
  const high = (a) => scores.get(a.w.address.toLowerCase()).riskScore >= 80;
  const ring = actors.filter((a) => a.isScalper);
  const skipped = actors.filter((a) => !a.isScalper && compressedRoles.includes(a.role));
  const normal = actors.filter((a) => !a.isScalper && !compressedRoles.includes(a.role));
  const got = ring.filter((a) => acquired.has(a.id));
  const ratio = (list) => `${list.filter(high).length}/${list.length}（${list.length ? (100 * list.filter(high).length / list.length).toFixed(1) : "0.0"}%）`;
  const review = (a) => scores.get(a.w.address.toLowerCase()).riskScore >= 50;
  const table = { "集團高風險比例": ratio(ring), "集團進審核名單（中風險以上）": `${ring.filter(review).length}/${ring.length}`, "正常群體被標高風險": normal.filter(high).length, "有票黃牛召回": ratio(got) };
  if (skipped.length) table["入金時間被壓縮的單人粉絲被標高風險（不計）"] = `${skipped.filter(high).length}/${skipped.length}`;
  console.table(table);
  return normal.some(high);
}
module.exports = { generateScenario, makeAttackPass, request, riskClient, reportRisk };
