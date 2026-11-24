// 只截一個畫面（桌機＋手機各一張），改版時快速檢查用。需先 npm run dev。
// 用法：node web/scripts/shot-one.mjs <路徑，例如 /> <檔名> [demo 帳號索引]
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const [url = "/", name = "shot", role] = process.argv.slice(2);
const BASE = process.env.FT_WEB_URL || "http://localhost:5173";
const OUT = path.join(import.meta.dirname, "..", "screens");
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
for (const [tag, viewport] of [["desktop", { width: 1280, height: 860 }], ["phone", { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ignoreHTTPSErrors: true, locale: "zh-TW", colorScheme: process.env.PW_DARK ? "dark" : "light" });
  if (role !== undefined) {
    await ctx.addInitScript((idx) => sessionStorage.setItem("fairticket.account", JSON.stringify({ kind: "demo", index: idx })), Number(role));
  }
  const page = await ctx.newPage();
  page.on("console", (m) => m.type() === "error" && console.log(`[${tag}] console: ${m.text()}`));
  page.on("response", (r) => r.status() >= 400 && console.log(`[${tag}] ${r.status()} ${r.url()}`));
  page.on("pageerror", (e) => console.log(`[${tag}] pageerror: ${e.message}`));
  await page.goto(BASE + url, { waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  const file = path.join(OUT, `${name}-${tag}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log(file);
  await ctx.close();
}
await browser.close();
