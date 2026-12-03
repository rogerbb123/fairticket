// 自動走過所有畫面並截圖（需先 npm run dev）。也記錄瀏覽器主控台錯誤，當作前端的冒煙測試。
// 用法：node web/scripts/screens.mjs [輸出資料夾，預設 web/screens]  （截圖不進版本控制）
// 環境變數：FT_WEB_URL（網址）、PW_CHANNEL=msedge（改用系統瀏覽器）、SCREENS_ONLY（只跑部分畫面）
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.FT_WEB_URL || "http://localhost:5173";
const OUT = path.resolve(process.argv[2] || path.join(import.meta.dirname, "..", "screens"));
fs.mkdirSync(OUT, { recursive: true });

// demo 帳號索引（contracts/lib/demo-accounts.js）
const ROLE = { organizer: 1, gate: 2, fanA: 3, fanB: 4, noMeId: 8, scalper1: 10, wheel: 18 };

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };

const errors = [];

async function shot(browser, name, { role, url, viewport = DESKTOP, before, after, wait = 1500, full = true }) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ignoreHTTPSErrors: true, locale: "zh-TW" });
  if (role !== undefined) {
    await ctx.addInitScript((idx) => sessionStorage.setItem("fairticket.account", JSON.stringify({ kind: "demo", index: idx })), ROLE[role]);
  }
  const page = await ctx.newPage();
  page.on("console", (m) => m.type() === "error" && errors.push(`[${name}] console: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`[${name}] pageerror: ${e.message}`));
  try {
    const target = typeof url === "function" ? await url(page) : url;
    await page.goto(BASE + target, { waitUntil: "networkidle" });
    if (before) await before(page);
    await page.waitForTimeout(wait);
    if (after) await after(page);
    await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full });
    console.log(`✓ ${name}`);
    return page;
  } catch (e) {
    errors.push(`[${name}] 截圖失敗：${e.message.split("\n")[0]}`);
    console.log(`✗ ${name}`);
  } finally {
    await ctx.close();
  }
}

// 找粉絲 小貝 在活動 #3 的票號
async function firstTicket(browser) {
  const ctx = await browser.newContext();
  await ctx.addInitScript((idx) => sessionStorage.setItem("fairticket.account", JSON.stringify({ kind: "demo", index: idx })), ROLE.fanB);
  const page = await ctx.newPage();
  await page.goto(BASE + "/me", { waitUntil: "networkidle" });
  await page.waitForTimeout(2000);
  const href = await page.locator('a[href^="/ticket/"]').first().getAttribute("href").catch(() => null);
  await ctx.close();
  return href ? href.split("/")[2] : null;
}

const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
const ticket = await firstTicket(browser);
const clickText = (t) => async (p) => {
  const b = p.getByRole("button", { name: t }).first();
  if (await b.count()) await b.click();
};

const plan = [
  ["01-home", { role: "fanA", url: "/" }],
  ["02-event2-register", { role: "fanA", url: "/e/2" }],
  ["03-event2-register-phone", { role: "fanA", url: "/e/2", viewport: PHONE }],
  ["04-event2-no-meid", { role: "noMeId", url: "/e/2", before: clickText(/登記/) }],
  ["05-event1-drawn", { role: "fanA", url: "/e/1" }],
  ["06-my-tickets-phone", { role: "fanB", url: "/me", viewport: PHONE }],
  ...(ticket
    ? [
        ["07-entry-code-phone", { role: "fanB", url: `/ticket/${ticket}`, viewport: PHONE, wait: 2500 }],
        ["08-manage-ticket-phone", { role: "fanB", url: `/ticket/${ticket}/manage`, viewport: PHONE }],
      ]
    : []),
  ["09-wallet", { role: "fanB", url: "/wallet" }],
  ["10-org-events", { role: "organizer", url: "/org" }],
  ["11-org-create", { role: "organizer", url: "/org/new", wait: 2500 }],
  ["12-org-manage-2", { role: "organizer", url: "/org/2" }],
  ["13-org-manage-3", { role: "organizer", url: "/org/3" }],
  // C-9：重啟後不會沿用上一條鏈的分析結果，先重新分析再截圖（後面的貼文比對也用得到風險分數）
  ["14-org-risk-1", { role: "organizer", url: "/org/1/risk", wait: 1500, before: async (p) => {
    await p.getByRole("button", { name: "重新分析鏈上資料" }).click();
    await p.getByText("分析帳號").first().waitFor({ timeout: 120000 });
  } }],
  ["15-gate-phone", { role: "gate", url: "/gate", viewport: PHONE, wait: 3000 }],
  ["15b-gate-offline-phone", { role: "gate", url: "/gate", viewport: PHONE, wait: 3000, after: async (p) => { await p.getByLabel("模擬離線").check(); await p.waitForTimeout(500); } }],
  ["14b-org-risk-post", { role: "organizer", url: "/org/1/risk", wait: 1500, full: false, after: async (p) => {
    await p.getByRole("button", { name: "載入範例假貼文" }).click();
    await p.getByRole("button", { name: "使用" }).nth(4).click({ timeout: 15000 });
    await p.getByRole("button", { name: "比對這則貼文" }).click();
    await p.getByText(/比對時的持有人|沒有找到票號|鏈上沒有/).first().waitFor({ timeout: 90000 });
    await p.getByText(/比對時的持有人/).first().scrollIntoViewIfNeeded();
  } }],
  ["16-verify-1", { url: "/verify/1", wait: 3000 }],
  ["17-not-found", { url: "/nope" }],
  ["18-home-no-account-phone", { url: "/", viewport: PHONE }],
  // 分批搶購（活動 #4 販售中、#5 開賣倒數）；選票區在獨立的購買頁 /e/:id/buy（票區卡是按鈕）
  ["19-event4-batch", { role: "fanA", url: "/e/4/buy", after: async (p) => { await p.locator(".zcard-head").nth(1).click(); await p.waitForTimeout(300); } }],
  ["19b-event4-batch-phone", { role: "fanA", url: "/e/4/buy", viewport: PHONE, after: async (p) => { await p.locator(".zcard-head").nth(2).click(); await p.waitForTimeout(300); } }],
  ["20-event5-upcoming-phone", { role: "fanA", url: "/e/5", viewport: PHONE }],
  ["21-event4-my-seats-phone", { role: "fanB", url: "/e/4", viewport: PHONE }],
  ["22-org-create-batch", { role: "organizer", url: "/org/new", wait: 2000, after: async (p) => { await p.getByRole("radio", { name: /分批搶購/ }).click(); await p.waitForTimeout(300); } }],
  ["23-org-manage-4", { role: "organizer", url: "/org/4" }],
  ["24-verify-4", { url: "/verify/4", wait: 3000 }],
  // 2026-11-10：查票、轉讓連結、志願、無障礙席、退票、透明度
  ["25-check-ticket-phone", { url: "/check/81", viewport: PHONE, wait: 2000 }],
  ["26-check-fake-phone", { url: "/check/99999", viewport: PHONE }],
  ["27-event6-prefs-phone", { role: "fanA", url: "/e/6", viewport: PHONE, before: clickText(/登記抽選/), wait: 2000 }],
  ["28-event4-accessible-phone", { role: "wheel", url: "/e/4/buy", viewport: PHONE, after: async (p) => { await p.locator(".zcard-head").nth(3).click(); await p.waitForTimeout(300); } }],
  ["29-event4-obstructed-phone", { role: "fanA", url: "/e/4/buy", viewport: PHONE, after: async (p) => { await p.locator(".zcard-head").nth(2).click(); await p.waitForTimeout(300); } }],
  ["30-wallet-phone", { role: "fanB", url: "/wallet", viewport: PHONE }],
  ["31-verify-3-transparency", { url: "/verify/3", wait: 3000 }],
  ["32-events", { role: "fanA", url: "/events" }],
  ["33-event4-buy", { role: "fanA", url: "/e/4/buy", wait: 2000 }],
  ["34-check", { url: "/check" }],
  ["35-live", { url: "/live", wait: 3000 }],
  ["36-about", { url: "/about" }],
  ["37-about-phone", { url: "/about", viewport: PHONE }],
];

// SCREENS_ONLY=正規表示式：只跑名稱符合的畫面（例如 SCREENS_ONLY=event4）
const only = process.env.SCREENS_ONLY ? new RegExp(process.env.SCREENS_ONLY) : null;
for (const [name, opts] of plan) if (!only || only.test(name)) await shot(browser, name, opts);
await browser.close();

fs.writeFileSync(path.join(OUT, "errors.txt"), errors.join("\n") + "\n");
console.log(`\n截圖：${OUT}\n瀏覽器錯誤 ${errors.length} 筆${errors.length ? "：\n" + errors.join("\n") : ""}`);
