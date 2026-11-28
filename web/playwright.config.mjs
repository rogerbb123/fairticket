import path from "node:path";
import { chromium } from "playwright";

function loopback(name) {
  const url = new URL(process.env[name]);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.href !== url.origin + "/") {
    throw new Error(`${name} must be an HTTP loopback origin with an explicit port`);
  }
  return url.origin;
}

export const baseURL = loopback("FT_E2E_WEB_URL");
export const rpcURL = loopback("FT_E2E_RPC_URL");
export const artifactDir = path.resolve(process.env.FT_E2E_ARTIFACTS || "test-results/lottery");
export const actionTimeout = 15000;
export const testTimeout = 150000;

export async function launchBrowser() {
  const errors = [];
  for (const channel of ["chrome", "msedge", undefined]) {
    try {
      const browser = await chromium.launch({ channel, headless: true, timeout: 12000 });
      console.log(`Browser: ${channel ?? "Playwright Chromium"} ${browser.version()}`);
      return browser;
    } catch (error) {
      errors.push(`${channel ?? "chromium"}: ${error.message}`);
    }
  }
  throw new Error(`No usable browser. Install Chromium only if Chrome and Edge are unavailable.\n${errors.join("\n")}`);
}
