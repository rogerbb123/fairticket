import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Contract, JsonRpcProvider, keccak256, parseEther, verifyMessage } from "ethers";
import { actionTimeout, artifactDir as runArtifacts, baseURL, launchBrowser, rpcURL, testTimeout } from "../../playwright.config.mjs";

const zoneNames = ["票區 A", "票區 B"];
const fans = [
  { index: 3, prefs: [0, 1] },
  { index: 4, prefs: [0, 1] },
  { index: 5, prefs: [0, 1] },
];
const none = 255;
const expectPassV2 = process.env.FT_E2E_EXPECT_PASS_V2 === "1";
const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;

test("organizer creates a lottery, three fans register, and an anonymous visitor verifies the draw",
  { timeout: testTimeout }, () => lotteryScenario({ caseName: "second-choice", title: "Browser E2E Lottery" }));

test("a new fan joins the full B waitlist after the draw without changing the original result",
  { timeout: testTimeout }, () => lotteryScenario({
    caseName: "post-draw-waitlist", title: "Browser E2E Late Waitlist", lateFanIndex: 6,
  }));

async function lotteryScenario({ caseName, title, lateFanIndex }) {
  const artifactDir = path.join(runArtifacts, caseName);
  await mkdir(artifactDir, { recursive: true });
  const provider = new JsonRpcProvider(rpcURL, undefined, { cacheTimeout: -1 });
  const browser = await launchBrowser();
  const actors = [];
  const diagnostics = [];
  const identityRequests = [];
  const passAudits = [];
  let stage = "read local chain configuration";
  async function openActor(name, index) {
    const context = await browser.newContext({ baseURL, timezoneId: "UTC", acceptDownloads: true });
    context.setDefaultTimeout(actionTimeout);
    context.setDefaultNavigationTimeout(actionTimeout);
    await context.route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    if (index !== undefined) {
      await context.addInitScript(({ index, origin }) => {
        if (location.origin === origin) sessionStorage.setItem("fairticket.account", JSON.stringify({ kind: "demo", index }));
      }, { index, origin: baseURL });
    }
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const page = await context.newPage();
    actors.push({ name, context, page });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.includes("/v1/identity/")) identityRequests.push(name);
    });
    page.on("pageerror", (error) => diagnostics.push(`${name} page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") diagnostics.push(`${name} console: ${message.text()}`);
    });
    page.on("response", (response) => {
      if (!response.ok()) diagnostics.push(`${name} HTTP ${response.status()}: ${response.url()}`);
    });
    return page;
  }
  try {
    assert.equal((await provider.getNetwork()).chainId, 31337n);
    const configResponse = await fetch(baseURL + "/pass/v1/config", { redirect: "error", signal: AbortSignal.timeout(actionTimeout) });
    assert.ok(configResponse.ok);
    const config = await configResponse.json();
    assert.equal(config.chainId, 31337);
    assert.equal(config.network, "localhost");
    assert.equal(config.identityMode, "mock");
    const ft = new Contract(config.contract, config.abi, provider);
    assert.notEqual(await provider.getCode(config.contract), "0x");
    const accounts = await provider.send("eth_accounts", []);
    const now = (await provider.getBlock("latest")).timestamp;
    const minute = Math.floor(now / 60) * 60;
    const end = minute + 600;
    const inputTime = (timestamp) => new Date(timestamp * 1000).toISOString().slice(0, 16);

    stage = "create lottery via organizer UI";
    const organizer = await openActor("organizer", 1);
    await organizer.goto("/org/new");
    await organizer.locator(".field").filter({ has: organizer.getByText("活動名稱", { exact: true }) }).locator("input").fill(title);
    await organizer.getByLabel("分類").selectOption("concert");
    for (const [index, name] of zoneNames.entries()) {
      await organizer.getByRole("textbox", { name: "價位名稱" }).nth(index).fill(name);
      await organizer.getByRole("spinbutton", { name: "張數", exact: true }).nth(index).fill("1");
    }
    for (const [label, timestamp] of [["登記開始", minute - 60], ["登記截止", end], ["開獎期限", end + 3600], ["活動開始", end + 7200]]) {
      await organizer.locator(".field").filter({ has: organizer.getByText(label, { exact: true }) })
        .locator('input[type="datetime-local"]').fill(inputTime(timestamp));
    }
    const [seedDownload] = await Promise.all([
      organizer.waitForEvent("download"),
      organizer.getByRole("button", { name: /下載種子檔/ }).click(),
    ]);
    const seedFile = path.join(artifactDir, "lottery-seed.json");
    await seedDownload.saveAs(seedFile);
    const seed = JSON.parse(await readFile(seedFile, "utf8"));
    assert.equal(keccak256(seed.seed), seed.seedCommit);
    assert.equal(seed.contract, config.contract);
    await organizer.getByRole("checkbox", { name: /已妥善保存種子檔/ }).check();
    await organizer.getByRole("button", { name: "③ 建立活動", exact: true }).click();
    await organizer.waitForURL(/\/org\/\d+$/);
    const eventId = BigInt(new URL(organizer.url()).pathname.split("/").at(-1));
    const [created] = await ft.getEventInfo(eventId);
    assert.equal(created.organizer.toLowerCase(), accounts[1].toLowerCase());
    assert.equal(created.seedCommit, seed.seedCommit);
    assert.equal(created.regEnd, BigInt(end));
    const zones = await ft.getZones(eventId);
    assert.deepEqual(zones.map(({ supply }) => supply), [1n, 1n]);
    assert.deepEqual(zones.map(({ price }) => price), [parseEther("0.005"), parseEther("0.003")]);
    console.log(`Created event ${eventId}: two zones with one seat each`);

    stage = "register three distinct fans through the UI";
    const fanPages = new Map();
    for (const { index, prefs } of fans) {
      const page = await openActor(`fan-${index}`, index);
      fanPages.set(accounts[index].toLowerCase(), page);
      await page.goto(`/e/${eventId}`);
      await page.getByRole("heading", { name: title, exact: true, level: 1 }).waitFor();
      const checkPass = expectPassV2 ? await observePassV2(page, config, accounts[index]) : null;
      await page.getByRole("link", { name: "前往登記抽選" }).click();
      await page.waitForURL(`**/e/${eventId}/buy`);
      await page.getByRole("button", { name: "登記抽選", exact: true }).click();
      await page.getByRole("heading", { name: "確認登記", exact: true }).waitFor();
      await page.getByRole("group", { name: "第一志願" }).getByRole("button", { name: new RegExp(zoneNames[prefs[0]]) }).click();
      await page.getByLabel(/第二志願（/).selectOption(String(prefs[1]));
      const [pass] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/pass/v1/pass" &&
          response.request().method() === "POST"),
        page.getByRole("button", { name: /確認並付款/ }).click(),
      ]);
      assert.equal(pass.status(), 200, `Fan ${index} did not receive a Pass`);
      await page.getByText(/登記完成！|你已經參加這場活動了/).first().waitFor();
      if (checkPass) passAudits.push(await checkPass(pass));
      console.log(`Fan ${index}: Pass issued and registration confirmed`);
    }
    const registrations = await ft.queryFilter(ft.filters.Registered(eventId), config.deployBlock);
    assert.deepEqual(registrations.map(({ args }) => args.wallet.toLowerCase()), fans.map(({ index }) => accounts[index].toLowerCase()));
    assert.deepEqual(registrations.map(({ args }) => [Number(args.pref1), Number(args.pref2)]), fans.map(({ prefs }) => prefs));
    assert.equal(new Set(registrations.map(({ args }) => args.nullifier)).size, 3);
    assert.equal(await ft.queueLength(eventId, 0), 3n);

    stage = "close registration and upload the original seed";
    await provider.send("evm_setNextBlockTimestamp", [end + 1]);
    await provider.send("evm_mine", []);
    await organizer.reload();
    await organizer.getByRole("button", { name: "結束登記", exact: true }).click();
    await organizer.getByText("上傳種子檔並開獎", { exact: true }).waitFor();
    assert.equal((await ft.getEventInfo(eventId))[1], 2n);
    await organizer.getByRole("button", { name: "出 6 個區塊" }).click();
    await organizer.getByText("可以上傳種子了。", { exact: false }).waitFor();
    await organizer.locator('#org-flow input[type="file"]').setInputFiles(seedFile);

    stage = "verify organizer statistics against actual allocation";
    const stat = (label) => organizer.locator(".stat").filter({ has: organizer.getByText(label, { exact: true }) }).locator(".v");
    await stat("中籤數").filter({ hasText: /^2$/ }).waitFor();
    await stat("候補中").filter({ hasText: /^1$/ }).waitFor();
    assert.equal(await stat("登記數").textContent(), "3");
    assert.equal((await ft.getEventInfo(eventId))[1], 4n);
    const queue = await ft.getQueue(eventId, 0, 0, 10);
    assert.equal(queue.length, 3);
    // All fans want A before B. Regardless of the shuffle, the second entry must receive B.
    assert.deepEqual(queue.map(({ assigned }) => assigned), [0n, 1n, BigInt(none)]);
    assert.ok(queue.every(({ pref1, pref2 }) => pref1 === 0n && pref2 === 1n));
    assert.deepEqual(queue.map(({ wallet }) => wallet.toLowerCase()).sort(), [...fanPages.keys()].sort());
    assert.equal(queue[2].withdrawn, false);
    assert.equal(queue[2].settled, false);
    assert.deepEqual((await ft.getZones(eventId)).map(({ allocated }) => allocated), [1n, 1n]);
    console.log("Draw confirmed: 3 registrations, 2 winners (one per zone), 1 waitlisted");

    stage = "verify the second-choice winner in their original browser context";
    const secondChoiceWinner = queue.find(({ pref1, pref2, assigned }) => pref1 !== assigned && pref2 === assigned);
    assert.ok(secondChoiceWinner, "No original entrant was allocated their second choice");
    assert.equal(secondChoiceWinner.assigned, 1n);
    const winnerPage = fanPages.get(secondChoiceWinner.wallet.toLowerCase());
    assert.ok(winnerPage, "The chain-selected winner must have an existing fan context");
    await winnerPage.goto("/me");
    const winnerEvent = winnerPage.getByRole("article").filter({
      has: winnerPage.getByRole("heading", { name: title, exact: true }),
    });
    await winnerEvent.getByText("恭喜中籤！（" + zoneNames[1] + "）", { exact: true }).waitFor();
    console.log("Second-choice winner " + short(secondChoiceWinner.wallet) + ": My Tickets shows " + zoneNames[1]);


    let lateWallet;
    if (lateFanIndex !== undefined) {
      stage = "check the original B waitlist and the newcomer eligibility";
      const b = 1;
      const [before, beforeStatus] = await ft.getEventInfo(eventId);
      const headBefore = await ft.queueHead(eventId, b);
      const unsoldB = () => ft.unsold((eventId << 8n) | BigInt(b));
      const pendingB = () => ft.poolPending(eventId, b);
      const activeB = (entry) => !entry.withdrawn && !entry.settled && Number(entry.assigned) === none &&
        [entry.pref1, entry.pref2].includes(BigInt(b));
      const waitingBefore = queue.slice(Number(headBefore)).filter(activeB);
      const evidence = (label, value) => writeFile(path.join(artifactDir, label + ".json"),
        JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item, 2));

      lateWallet = accounts[lateFanIndex].toLowerCase();
      await evidence("chain-before", { eventId, status: beforeStatus, bHead: headBefore, unsold: await unsoldB(),
        poolPending: await pendingB(), queue, registrations: registrations.map(({ args }) => args) });
      assert.equal(beforeStatus, 4n);
      assert.equal(zones[b].supply, 1n);
      assert.equal((await ft.getZones(eventId))[b].allocated, 1n);
      assert.equal(await unsoldB(), 0n);
      assert.equal(await pendingB(), 0n);
      assert.equal((await ft.queryFilter(ft.filters.QueueJoined(eventId), config.deployBlock)).length, 0);
      assert.equal(waitingBefore.length, 1);
      const originalWaiter = waitingBefore[0];
      assert.equal(originalWaiter.wallet, queue[2].wallet);
      assert.ok(!queue.some(({ wallet }) => wallet.toLowerCase() === lateWallet));
      const originalPage = fanPages.get(originalWaiter.wallet.toLowerCase());
      await originalPage.goto("/e/" + eventId + "/buy");
      await originalPage.getByText("候補第 1 位", { exact: true }).waitFor();

      stage = "submit the post-draw B waitlist entry through the UI";
      const newcomer = await openActor("late-fan", lateFanIndex);
      await newcomer.goto("/e/" + eventId);
      await newcomer.getByRole("heading", { name: title, exact: true, level: 1 }).waitFor();
      const checkPass = expectPassV2 ? await observePassV2(newcomer, config, accounts[lateFanIndex]) : null;
      await newcomer.getByRole("link", { name: "加入候補", exact: true }).click();
      await newcomer.waitForURL("**/e/" + eventId + "/buy");
      await newcomer.getByRole("button", { name: "加入候補", exact: true }).click();
      await newcomer.getByRole("heading", { name: "確認加入候補", exact: true }).waitFor();
      await newcomer.getByRole("group", { name: "第一志願" }).getByRole("button", { name: /票區 B/ }).click();
      const [pass] = await Promise.all([
        newcomer.waitForResponse((response) => new URL(response.url()).pathname === "/pass/v1/pass" &&
          response.request().method() === "POST"),
        newcomer.getByRole("button", { name: /確認並付款/ }).click(),
      ]);
      assert.equal(pass.status(), 200);
      await newcomer.getByText(/已加入候補，有人釋出票|你已經參加這場活動了/).first().waitFor();

      if (checkPass) passAudits.push(await checkPass(pass));

      stage = "compare the B queue, original draw, and browser waitlist ranks";
      const joined = await ft.queryFilter(ft.filters.QueueJoined(eventId), config.deployBlock);
      const afterRegs = await ft.queryFilter(ft.filters.Registered(eventId), config.deployBlock);
      const afterQueue = await ft.getQueue(eventId, 0, 0, 10);
      const afterHead = await ft.queueHead(eventId, b);
      const [after, afterStatus] = await ft.getEventInfo(eventId);
      const waitingB = afterQueue.slice(Number(afterHead)).filter(activeB);
      const walletsB = waitingB.map(({ wallet }) => wallet.toLowerCase());
      await evidence("chain-after", { eventId, bHead: afterHead, queue: afterQueue, walletsB,
        registrations: afterRegs.map(({ args }) => args), queueJoined: joined.map(({ args }) => args),
        status: afterStatus, winners: after.winners, randomness: after.randomness });
      assert.equal(joined.length, 1);
      assert.equal(joined[0].args.wallet.toLowerCase(), lateWallet);
      assert.equal(joined[0].args.zone, 1n);
      assert.equal(joined[0].args.position, BigInt(queue.length));
      assert.deepEqual(afterRegs.map(({ args }) => [...args]), registrations.map(({ args }) => [...args]));
      assert.equal(afterQueue.length, 4);
      assert.deepEqual(afterQueue.slice(0, queue.length).map((entry) => [...entry]), queue.map((entry) => [...entry]));
      const lateEntry = afterQueue.at(-1);
      assert.equal(lateEntry.wallet.toLowerCase(), lateWallet);
      assert.equal(lateEntry.nullifier, joined[0].args.nullifier);
      assert.ok(!queue.some(({ nullifier }) => nullifier === lateEntry.nullifier));
      assert.deepEqual([lateEntry.pref1, lateEntry.pref2, lateEntry.assigned], [1n, 255n, 255n]);
      assert.equal(lateEntry.settled, false);
      assert.equal(lateEntry.withdrawn, false);
      assert.deepEqual(walletsB, [originalWaiter.wallet.toLowerCase(), lateWallet]);
      assert.equal(afterHead, headBefore);
      assert.equal(afterStatus, beforeStatus);
      assert.equal(after.winners, before.winners);
      assert.equal(after.randomness, before.randomness);
      assert.equal(await unsoldB(), 0n);
      assert.equal(await pendingB(), 0n);
      await newcomer.getByText("候補第 2 位", { exact: true }).waitFor();
      await originalPage.reload();
      await originalPage.getByText("候補第 1 位", { exact: true }).waitFor();
      await organizer.reload();
      await stat("候補中").filter({ hasText: /^2$/ }).waitFor();
      assert.equal(await stat("中籤數").textContent(), "2");
      console.log("Event " + eventId + ": original B waitlist rank 1, newcomer rank 2; organizer waitlist 1 → 2");
    }

    stage = "verify the draw anonymously through the browser";
    const visitor = await openActor("anonymous");
    await visitor.goto(`/verify/${eventId}`);
    await visitor.getByRole("heading", { name: "抽選驗證", exact: true }).waitFor();
    assert.equal(await visitor.evaluate(() => sessionStorage.getItem("fairticket.account")), null);
    await visitor.getByRole("status").filter({ has: visitor.getByText("這場抽選沒有被動手腳", { exact: true }) }).waitFor();
    const drawStat = (label) => visitor.locator(".stat").filter({
      has: visitor.getByText(label, { exact: true }),
    }).locator(".v");
    for (const [label, count] of [["登記", 3], ["中籤", 2], ["候補", 1]]) {
      assert.equal(await drawStat(label).textContent(), String(count));
    }

    const summary = visitor.locator("summary").filter({ hasText: /^完整名單（3 人）$/ });
    const roster = visitor.locator("details").filter({ has: summary });
    assert.equal(await roster.getAttribute("open"), null);
    await summary.click();
    const table = roster.getByRole("table");
    await table.waitFor({ state: "visible" });
    const rows = await table.locator("tbody").getByRole("row").all();
    assert.equal(rows.length, queue.length);
    for (const [index, entry] of queue.entries()) {
      const cells = await rows[index].getByRole("cell").allTextContents();
      const preferences = [entry.pref1, entry.pref2].map((zone) => zoneNames[Number(zone)]).join("、");
      assert.deepEqual(cells, [String(index + 1), short(entry.wallet), preferences,
        Number(entry.assigned) === none ? "候補" : `中籤：${zoneNames[Number(entry.assigned)]}`]);
    }
    const lateJoinCount = roster.getByText(/^另有 \d+ 人在抽選後加入候補$/);
    if (lateWallet) {
      await lateJoinCount.waitFor({ state: "visible" });
      assert.equal(await lateJoinCount.textContent(), "另有 1 人在抽選後加入候補");
      assert.ok(!(await table.innerText()).toLowerCase().includes(short(lateWallet).toLowerCase()));
    } else {
      assert.equal(await lateJoinCount.count(), 0);
    }
    console.log("Anonymous verification passed: browser order, preferences and results match the chain");
    if (expectPassV2) {
      stage = "verify the absence of public identity requests";
      assert.deepEqual(identityRequests, []);
      assert.equal(passAudits.length, lateFanIndex === undefined ? 3 : 4);
      console.log("Pass v2: " + passAudits.length + " verified purchase proofs; no public identity requests");
    }
  } catch (error) {
    await writeFile(path.join(artifactDir, "failure.log"), [stage, error.stack, ...diagnostics].join("\n"));
    await Promise.allSettled(actors.map(async ({ name, context, page }) => {
      await Promise.allSettled([
        page.screenshot({ path: path.join(artifactDir, `${name}.png`), fullPage: true, timeout: 5000 }),
        context.tracing.stop({ path: path.join(artifactDir, `${name}-trace.zip`) }),
      ]);
    }));
    throw new Error(`Failed at ${stage}: ${error.message}`, { cause: error });
  } finally {
    if (expectPassV2) await writeFile(path.join(artifactDir, "pass-v2-audit.json"),
      JSON.stringify({ identityRequests, passAudits }, null, 2));
    await browser.close();
    provider.destroy();
  }
}

async function observePassV2(page, config, wallet) {
  const timeline = [];
  const passPath = "/pass/v1/pass";
  const rpcPath = "/pass/v1/rpc";
  const onRequest = (request) => {
    if (request.method() !== "POST") return;
    const pathname = new URL(request.url()).pathname;
    if (pathname === passPath) timeline.push("pass:request");
    if (pathname === rpcPath) {
      const payload = request.postDataJSON();
      for (const { method } of [payload].flat()) {
        if (method === "eth_sendRawTransaction") timeline.push("transaction:submit");
      }
    }
  };
  const onResponse = (response) => {
    if (new URL(response.url()).pathname === passPath && response.request().method() === "POST") {
      timeline.push("pass:" + response.status());
    }
  };
  page.on("request", onRequest);
  page.on("response", onResponse);

  // Observe the installed demo wallet's actual signing call and forward it unchanged.
  await page.evaluate(async () => {
    const resource = performance.getEntriesByType("resource").find(({ name }) =>
      new URL(name).pathname.endsWith("/ethers.js"));
    if (!resource) throw new Error("Could not locate the Web's loaded ethers module");
    const { HDNodeWallet } = await import(resource.name);
    const original = HDNodeWallet.prototype.signMessage;
    window.e2eSignedMessages = [];
    HDNodeWallet.prototype.signMessage = function (message) {
      window.e2eSignedMessages.push(message);
      return original.call(this, message);
    };
  });

  return async (response) => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    const body = response.request().postDataJSON();
    const messages = await page.evaluate(() => window.e2eSignedMessages);
    assert.equal(messages.length, 1, "Expected one wallet message signature for this purchase");
    const [message] = messages;
    assert.equal(typeof message, "string");
    assert.ok(message.includes("FairTicket 申請購票通行證 v2"));
    const fields = message.split("\n");
    const deployment = "部署：" + config.deploymentId;
    const contract = "合約：" + config.contract.toLowerCase();
    assert.ok(typeof config.deploymentId === "string" && config.deploymentId.length > 0);
    assert.ok(fields.includes(deployment));
    assert.ok(fields.includes(contract));
    assert.ok(fields.includes("錢包：" + wallet.toLowerCase()));
    assert.ok(fields.includes("有效到：" + body.auth.until));
    assert.equal(body.address.toLowerCase(), wallet.toLowerCase());
    assert.equal(verifyMessage(message, body.auth.sig).toLowerCase(), wallet.toLowerCase());
    for (const altered of [message.replace(deployment, deployment + "-other"), message.replace(contract, "合約：" + "0x" + "00".repeat(20))]) {
      assert.notEqual(verifyMessage(altered, body.auth.sig).toLowerCase(), wallet.toLowerCase());
    }
    assert.deepEqual(timeline, ["pass:request", "pass:200", "transaction:submit"]);
    return { wallet, eventId: body.eventId, deploymentId: config.deploymentId, contract: config.contract,
      until: body.auth.until, signatures: messages.length, timeline };
  };
}
