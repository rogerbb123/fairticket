// 身分驗證服務 API（規格書第 12 節）
const express = require("express");
const cors = require("cors");
const { Wallet, NonceManager, Contract, isAddress, getAddress, ZeroAddress, verifyMessage, keccak256, toUtf8Bytes, parseEther } = require("ethers");
const { saltToBytes32, computeNullifier, signPass, signAccessPass, passAuthMessage, PASS_AUTH_MAX_SEC } = require("./signing");
const { parseAction, recoverSigner, MAX_DEADLINE_SEC } = require("./relay");
const { crewKey, crewStore: sybilCrewStore, newRecord: newCrewRecord, stepCrew, summarize: summarizeCrew, unfinished: unfinishedCrew } = require("./sybil");
const { findCosmosTx, explorerTxUrl, explorerBlockUrl } = require("./explorer");
const { send: sendTx } = require("./gas"); // 平台錢包送合約交易時多留手續費額度

const PASS_TTL_SEC = 600; // ID-4：10 分鐘
const RATE_LIMIT = { windowMs: 60_000, max: 5 }; // 同一地址 1 分鐘內最多 5 次
const ADMIN_SIG_TTL = 300;

const ERR = {
  BAD_REQUEST: [400, "資料有誤，請重新整理"],
  NO_ME_ID: [403, "請先在 ME Pass 建立 ME ID 並綁定此錢包"],
  NOT_ACCESSIBLE: [403, "無障礙席需要先完成無障礙資格確認"],
  KYC_INCOMPLETE: [403, "請先完成 ME ID 進階認證"],
  AUTH_INVALID: [401, "簽章無效，請重新登入"],
  NOT_ORGANIZER: [403, "只有這場活動的主辦方可以修改"],
  NOT_GATE: [403, "這個錢包沒有被授權驗這場活動"],
  EVENT_NOT_FOUND: [404, "找不到此活動"],
  NOT_REVOKED: [403, "只有被主辦方取消票券的持票人可以申訴這張票"],
  APPEAL_CLOSED: [409, "主辦方已回覆這件申訴"],
  APPEAL_NOT_FOUND: [404, "找不到這件申訴"],
  RELAY_DISABLED: [503, "目前沒有開放手續費代付，請改用自己的錢包送出"],
  RELAY_REJECTED: [400, "這個操作無法完成"],
  RATE_LIMITED: [429, "請稍後再試"],
  SYBIL_TACTIC_USED: [409, "這場活動已經演練過其他手法；不同手法的人頭混在同一場會互相干擾，請另建一場抽選活動"],
  IMAGE_INVALID: [400, "圖片格式不支援，請用 JPG、PNG 或 WebP"],
  IMAGE_STORE_FAILED: [502, "圖片儲存失敗，請稍後再試"],
  NOT_FOUND: [404, "找不到"],
  METHOD_NOT_ALLOWED: [403, "不允許的操作"],
  CHAIN_UNAVAILABLE: [502, "網路忙碌，請稍後再試"],
  TX_NOT_FOUND: [404, "找不到這筆交易，可能還沒上鏈，請稍後再試"],
  NO_EXPLORER: [404, "這個網路沒有區塊瀏覽器"],
};

function fail(res, code, detail) {
  const [status, message] = ERR[code];
  return res.status(status).json({ error: { code, message, ...(detail ? { detail } : {}) } });
}

// 只轉發讀取與「已簽好」的交易；節點代簽、測試鏈管理指令一律擋下
const RPC_BLOCKED = new Set(["eth_sign", "eth_signTransaction", "eth_sendTransaction", "eth_signTypedData", "eth_signTypedData_v3", "eth_signTypedData_v4", "eth_accounts", "eth_coinbase"]);
const rpcAllowed = (m) => typeof m === "string" && (m === "net_version" || m === "web3_clientVersion" || (m.startsWith("eth_") && !RPC_BLOCKED.has(m)));

const short = (n) => (n ? `${n.slice(0, 10)}…` : null);

const wallNow = () => Math.floor(Date.now() / 1000);

/**
 * chainNow：通行證期限必須以「鏈上時間」計算（合約用 block.timestamp 檢查），不能用伺服器時鐘；
 * 測試網的區塊時間可能與伺服器有落差，本機鏈更會被快轉。
 * wallNow：主辦方簽章的時效以真實時間檢查（瀏覽器用 Date.now() 簽章）。
 */
function createApp({ cfg, identity, store, chain, chainNow, relayer = null, sponsor = null, logCache = null, now = wallNow, log = console, fetchImpl = fetch }) {
  chainNow = chainNow || (async () => Number((await chain.latestBlock()).timestamp));
  const app = express();
  if (cfg.trustProxy) app.set("trust proxy", cfg.trustProxy);
  app.use(cors({ origin: cfg.corsOrigins }));
  app.use(express.json({ limit: "256kb" }));
  // Express 4 接不住 async 路由丟出的錯誤（會變成未處理的 Promise 拒絕，整個服務直接結束），
  // 例如資料庫暫時連不上時的 /v1/appeals/mine。所有路由一律把錯誤轉給最後的錯誤處理。
  for (const m of ["get", "post", "put", "delete"]) {
    const orig = app[m].bind(app);
    app[m] = (path, ...handlers) => (handlers.length
      ? orig(path, ...handlers.map((h) => (typeof h === "function" ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next) : h)))
      : orig(path));
  }

  const signer = new Wallet(cfg.passSignerKey);
  const salt = saltToBytes32(cfg.secretSalt);
  const hits = new Map();
  const relayHits = new Map();
  const rpcHits = new Map(); // C-11：每個來源 IP 的固定 60 秒視窗
  const rpcRate = cfg.rpcRatePerMin ?? 600;
  const reserveWei = parseEther(String(cfg.platformReserveMec ?? "0"));
  let balanceCache = null;
  let balancePending = null;
  // C-13：平台餘額只供代付與體驗工具判斷，不影響 keeper。
  async function platformLow() {
    if (!sponsor || reserveWei <= 0n) return false;
    if (balanceCache && now() - balanceCache.at < 30) return balanceCache.low;
    if (!balancePending) {
      balancePending = (async () => {
        const balance = await chain.provider.getBalance(await sponsor.getAddress());
        balanceCache = { at: now(), low: balance < reserveWei };
        return balanceCache.low;
      })().finally(() => { balancePending = null; });
    }
    return balancePending;
  }
  async function reserveAllows(res, code) {
    try {
      if (!(await platformLow())) return true;
      fail(res, code);
    } catch {
      fail(res, "CHAIN_UNAVAILABLE");
    }
    return false;
  }
  // 定時清掉一分鐘前的限流紀錄，服務長時間執行時記憶體不會一直變大
  const pruneTimer = setInterval(() => {
    const t = Date.now();
    for (const [ip, v] of rpcHits) if (now() - v.start >= 60) rpcHits.delete(ip);
    for (const m of [hits, relayHits]) {
      for (const [k, v] of m) {
        const recent = v.filter((x) => t - x < RATE_LIMIT.windowMs);
        if (recent.length) m.set(k, recent);
        else m.delete(k);
      }
    }
  }, 5 * 60_000);
  pruneTimer.unref?.();

  function rateLimited(address) {
    const t = Date.now();
    const recent = (hits.get(address) || []).filter((x) => t - x < RATE_LIMIT.windowMs);
    recent.push(t);
    hits.set(address, recent);
    return recent.length > RATE_LIMIT.max;
  }

  /** 申請通行證的本人證明：錢包對 passAuthMessage 的簽章，期限最長 PASS_AUTH_MAX_SEC */
  function passAuthOk(wallet, auth) {
    if (typeof cfg.deploymentId !== "string" || !cfg.deploymentId.trim() || !isAddress(cfg.contractAddress || "")) return false;
    if (!auth || !Number.isSafeInteger(auth.until) || typeof auth.sig !== "string") return false;
    const t = now();
    if (auth.until < t || auth.until > t + PASS_AUTH_MAX_SEC) return false;
    try {
      return verifyMessage(passAuthMessage(wallet, auth.until, cfg.deploymentId, cfg.contractAddress), auth.sig).toLowerCase() === wallet.toLowerCase();
    } catch {
      return false;
    }
  }

  async function eventExists(eventId) {
    const organizer = await chain.getOrganizer(eventId);
    return organizer && organizer !== ZeroAddress ? organizer : null;
  }

  const parseEventId = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };

  // ── GET /v1/health ──
  app.get("/v1/health", async (_req, res) => {
    try {
      const [chainId, block] = await Promise.all([chain.chainId(), chain.latestBlock()]);
      const platform = sponsor ? { platformLow: await platformLow() } : {};
      res.json({ ...platform, ...(logCache ? { logCache: logCache.status() } : {}), ok: true, chainId, latestBlock: block.number, chainTime: block.timestamp, contract: cfg.contractAddress, identityMode: identity.mode, store: store.kind });
    } catch {
      res.status(502).json({ ok: false, error: { code: "CHAIN_UNAVAILABLE", message: ERR.CHAIN_UNAVAILABLE[1] } });
    }
  });

  // ── GET /v1/explorer/tx/:hash ── 轉址到 ME 區塊瀏覽器的交易頁（瀏覽器只認外層交易編號，見 explorer.js）
  const explorerCache = new Map(); // 0x 編號 → 瀏覽器網址（已上鏈的交易不會變）
  app.get("/v1/explorer/tx/:hash", async (req, res) => {
    const hash = String(req.params.hash || "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return fail(res, "BAD_REQUEST");
    if (!cfg.explorerUrl || !chain.provider) return fail(res, "NO_EXPLORER");
    const key = hash.toLowerCase();
    if (explorerCache.has(key)) return res.redirect(302, explorerCache.get(key));
    try {
      const found = await findCosmosTx({ provider: chain.provider, restUrl: cfg.meHubRestUrl, fetchImpl }, hash);
      if (!found) return fail(res, "TX_NOT_FOUND");
      const url = found.hash ? explorerTxUrl(cfg.explorerUrl, found.hash) : explorerBlockUrl(cfg.explorerUrl, found.height);
      if (explorerCache.size > 2000) explorerCache.clear();
      explorerCache.set(key, url);
      return res.redirect(302, url);
    } catch (e) {
      log.warn?.(`瀏覽器連結查詢失敗：${short(hash)}（${e.message}）`);
      return fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // ── GET /v1/config ── 前端執行時設定（合約地址、ABI；本機鏈另附 demo 帳號名單）
  app.get("/v1/config", async (_req, res) => {
    try {
      const chainId = await chain.chainId();
      res.json({
        network: cfg.network,
        chainId,
        contract: cfg.contractAddress,
        deployBlock: cfg.deployBlock || 0,
        abi: cfg.abi,
        deploymentId: cfg.deploymentId ?? null, // C-15：公開部署資訊
        modules: { sales: cfg.modules?.sales ?? null, relay: cfg.modules?.relay ?? null },
        relay: !!relayer && !(await platformLow()), // 是否提供手續費代付
        demoAccounts: chainId === 31337 ? cfg.demoAccounts || null : null,
        explorer: cfg.explorerUrl || null,
        identityMode: identity.mode, // mock＝體驗模式（模擬身分），mehub＝真實 ME ID
        demoTools: demoToolsOn(),
        demoLink: linkOn(), // 黃牛攻擊實驗室可以綁小號
        faucet: faucetOn(),
      });
    } catch {
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // ── POST /v1/pass ──
  app.post("/v1/pass", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const { address, eventId: rawId, access } = req.body || {};
    const eventId = parseEventId(rawId);
    if (!isAddress(address) || !eventId) return fail(res, "BAD_REQUEST");
    const wallet = getAddress(address);
    // 先確認是錢包本人申請，再計入限流：別人無法用你的地址把你的申請次數用完
    if (!passAuthOk(wallet, req.body.auth)) return fail(res, "AUTH_INVALID");
    if (rateLimited(wallet.toLowerCase())) return fail(res, "RATE_LIMITED");

    let result = "ok";
    try {
      if (!(await eventExists(eventId))) {
        result = "EVENT_NOT_FOUND";
        return fail(res, "EVENT_NOT_FOUND");
      }
      const id = await identity.lookup(wallet);
      if (!id.hasMeId || !id.did) {
        result = "NO_ME_ID";
        return fail(res, "NO_ME_ID");
      }
      if (!id.kycVerified) {
        result = "KYC_INCOMPLETE";
        return fail(res, "KYC_INCOMPLETE");
      }
      const nullifier = computeNullifier(salt, id.did, eventId);
      const expiry = (await chainNow()) + PASS_TTL_SEC;
      const chainId = await chain.chainId();
      // 無障礙席：另外簽發無障礙資格通行證（合約以 FT_ACCESS 前綴驗證）
      if (access === true && !id.accessible) {
        result = "NOT_ACCESSIBLE";
        return fail(res, "NOT_ACCESSIBLE");
      }
      const fields = { wallet, nullifier, eventId, expiry, chainId, contract: cfg.contractAddress };
      const pass = await (access === true ? signAccessPass : signPass)(signer, fields);
      // ID-5、12.2 第 6 步：日誌只記地址、活動編號、匿名代號前 8 碼（不含 ME ID）
      log.info?.(`[pass] ${wallet} 活動 ${eventId} 代號 ${short(nullifier)}`);
      await store.logPassRequest({ address: wallet.toLowerCase(), event_id: eventId, nullifier_prefix: nullifier.slice(0, 10), result });
      return res.json({ nullifier, expiry, pass });
    } catch (e) {
      result = "CHAIN_UNAVAILABLE";
      log.warn?.(`[pass] 失敗 ${wallet} 活動 ${eventId}: ${e.message}`);
      return fail(res, "CHAIN_UNAVAILABLE");
    } finally {
      if (result !== "ok") store.logPassRequest({ address: wallet.toLowerCase(), event_id: eventId, nullifier_prefix: null, result }).catch(() => {});
    }
  });

  // ── POST /v1/rpc ── 轉發 JSON-RPC（測試網只有 http，瀏覽器會擋）
  app.post("/v1/rpc", async (req, res) => {
    const body = req.body;
    const calls = Array.isArray(body) ? body : [body];
    if (!calls.length || calls.length > 50) return fail(res, "BAD_REQUEST");
    for (const c of calls) if (!rpcAllowed(c?.method)) return fail(res, "METHOD_NOT_ALLOWED", c?.method);
    // C-11：批次逐筆計數，超額時整批都不轉發。
    if (rpcRate > 0) {
      const t = now();
      let window = rpcHits.get(req.ip);
      if (!window || t - window.start >= 60) {
        window = { start: t, count: 0 };
        rpcHits.set(req.ip, window);
      }
      if (window.count + calls.length > rpcRate) return fail(res, "RATE_LIMITED");
      window.count += calls.length;
    }
    if (logCache && calls.every((c) => c.method === "eth_getLogs")) {
      try {
        const results = await Promise.all(calls.map((c) => logCache.query(c.params?.[0])));
        if (results.every((result) => result !== null)) {
          const replies = calls.map((c, i) => ({ jsonrpc: "2.0", id: c.id, result: results[i] }));
          return res.json(Array.isArray(body) ? replies : replies[0]);
        }
      } catch {
        log.warn?.("[logs] 快取查詢失敗，改由節點回答");
      }
    }
    // 讀取最多試 3 次；送交易只送一次（重送可能造成誤判失敗）
    const maxAttempts = chain.retryable && !chain.retryable(body) ? 1 : 3;
    for (let attempt = 1; ; attempt++) {
      try {
        return res.json(await chain.rpc(body));
      } catch (e) {
        if (attempt >= maxAttempts) {
          log.warn?.(`[rpc] 失敗（第 ${attempt} 次）：${e.message}`);
          return fail(res, "CHAIN_UNAVAILABLE");
        }
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  });

  // ── GET /v1/events、/v1/events/:eventId ── 鏈下活動資訊（EV-4）
  app.get("/v1/events", async (_req, res) => {
    try {
      res.json({ events: await store.listEventMeta() });
    } catch (error) {
      log.warn?.("[events] 讀取活動清單失敗：" + error.message);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  app.get("/v1/events/:eventId", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    if (!eventId) return fail(res, "BAD_REQUEST");
    const meta = await store.getEventMeta(eventId);
    if (!meta) return fail(res, "EVENT_NOT_FOUND");
    res.json(meta);
  });

  // ── PUT /v1/events/:eventId ── 主辦方以錢包簽章上傳活動資訊
  app.put("/v1/events/:eventId", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    const meta = req.body?.meta;
    const address = req.get("x-ft-address");
    const ts = Number(req.get("x-ft-timestamp"));
    const sig = req.get("x-ft-signature");
    if (!eventId || !meta || typeof meta !== "object" || !isAddress(address || "") || !sig || !ts) return fail(res, "BAD_REQUEST");
    const clean = sanitizeMeta(meta);
    if (!clean) return fail(res, "BAD_REQUEST");
    if (Math.abs(now() - ts) > ADMIN_SIG_TTL) return fail(res, "AUTH_INVALID");
    let recovered;
    try {
      recovered = verifyMessage(metaMessage(eventId, ts, meta), sig);
    } catch {
      return fail(res, "AUTH_INVALID");
    }
    if (recovered.toLowerCase() !== address.toLowerCase()) return fail(res, "AUTH_INVALID");
    try {
      const organizer = await eventExists(eventId);
      if (!organizer) return fail(res, "EVENT_NOT_FOUND");
      if (organizer.toLowerCase() !== recovered.toLowerCase()) return fail(res, "NOT_ORGANIZER");
      await store.upsertEventMeta(eventId, clean);
      res.json({ ok: true });
    } catch (error) {
      log.warn?.("[events] 更新活動資料失敗：" + error.message);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // ── POST /v1/events/:eventId/images ── 主辦方上傳活動圖片（海報、座位圖、介紹用圖）
  // 請求內容就是圖片本身（image/jpeg、png、webp，5MB 以內）；簽章內容含檔案雜湊，換檔案就要重簽
  app.post("/v1/events/:eventId/images", express.raw({ type: IMAGE_TYPES, limit: IMAGE_MAX_BYTES }), async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    const address = req.get("x-ft-address");
    const ts = Number(req.get("x-ft-timestamp"));
    const sig = req.get("x-ft-signature");
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!eventId || !buf || !buf.length || !isAddress(address || "") || !sig || !ts) return fail(res, "BAD_REQUEST");
    const type = imageType(buf);
    if (!type || type !== req.get("content-type")) return fail(res, "IMAGE_INVALID");
    if (Math.abs(now() - ts) > ADMIN_SIG_TTL) return fail(res, "AUTH_INVALID");
    let recovered;
    try {
      recovered = verifyMessage(imageMessage(eventId, ts, keccak256(buf)), sig);
    } catch {
      return fail(res, "AUTH_INVALID");
    }
    if (recovered.toLowerCase() !== address.toLowerCase()) return fail(res, "AUTH_INVALID");
    if (over(`img:${recovered.toLowerCase()}`, 600_000, 40)) return fail(res, "RATE_LIMITED");
    try {
      const organizer = await eventExists(eventId);
      if (!organizer) return fail(res, "EVENT_NOT_FOUND");
      if (organizer.toLowerCase() !== recovered.toLowerCase()) return fail(res, "NOT_ORGANIZER");
    } catch {
      return fail(res, "CHAIN_UNAVAILABLE");
    }
    try {
      res.json({ url: await store.uploadImage(eventId, buf, type, keccak256(buf).slice(2, 26)) });
    } catch (e) {
      console.warn("[images] 上傳失敗：", e.message);
      fail(res, "IMAGE_STORE_FAILED");
    }
  });

  // ── GET /v1/images/:name ── 沒有 Supabase 時（記憶體模式）由服務自己提供上傳的圖片
  app.get("/v1/images/:name", async (req, res) => {
    const img = store.getImage ? await store.getImage(req.params.name) : null;
    if (!img) return fail(res, "NOT_FOUND");
    res.set({ "Content-Type": img.type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" }).send(img.buf);
  });

  // ── POST /v1/relay ── 手續費代付：粉絲簽好的操作由平台錢包送出（只限合約允許的 7 種、不涉及付款的操作）
  // ── 體驗模式工具（只在模擬身分時開放；真實 ME ID 模式一律關閉） ──
  const demoToolsOn = () => !!(cfg.demoTools && identity.mode === "mock" && sponsor);
  const faucetWei = cfg.faucetMec ? parseEther(String(cfg.faucetMec)) : 0n;
  const faucetOn = () => !!(faucetWei > 0n && identity.mode === "mock" && sponsor);
  const demoHits = new Map();
  /** 滑動視窗限流：key 在 windowMs 內超過 max 次回傳 true */
  function over(key, windowMs, max) {
    const t = Date.now();
    const recent = (demoHits.get(key) || []).filter((x) => t - x < windowMs);
    recent.push(t);
    demoHits.set(key, recent);
    return recent.length > max;
  }

  // POST /v1/demo/faucet { address }：體驗錢包自動領測試幣（每個地址 10 分鐘 1 次、每個 IP 每小時 10 次、全站每天 300 次）
  app.post("/v1/demo/faucet", async (req, res) => {
    if (!faucetOn()) return fail(res, "METHOD_NOT_ALLOWED");
    if (!(await reserveAllows(res, "METHOD_NOT_ALLOWED"))) return;
    const { address } = req.body || {};
    if (!isAddress(address || "")) return fail(res, "BAD_REQUEST");
    const wallet = getAddress(address);
    if (over(`f:${wallet}`, 600_000, 1) || over(`fip:${req.ip}`, 3_600_000, 10) || over("fday", 86_400_000, 300)) return fail(res, "RATE_LIMITED");
    try {
      const bal = await chain.provider.getBalance(wallet);
      if (bal >= faucetWei / 2n) return res.json({ ok: true, skipped: true });
      const tx = await sponsor.sendTransaction({ to: wallet, value: faucetWei });
      await tx.wait();
      log.info?.(`[faucet] ${wallet} ${cfg.faucetMec} MEC`);
      res.json({ ok: true, txHash: tx.hash });
    } catch (e) {
      log.warn?.(`[faucet] 失敗 ${wallet}: ${e.message}`);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // POST /v1/demo/sybils/:eventId { count, tactic }：紅隊演練（主辦方簽章）。現場依手法建立人頭錢包並登記（多票區抽選時都登記票區 0），
  // 之後按「重新分析」看 AI 能不能抓到。人頭各自是不同的模擬 ME ID（等同「租用真人身分」），合約會接受，只有 AI 能從資金關係看出來。
  // 一場只演練一種手法（不同手法的人頭混在同一場，AI 的分群會互相干擾）；同一手法可以再加人頭。
  // 人頭名單由 sybil.js 存檔，開獎後中籤的人頭依手法自動領票、釋出或 0 元轉讓；服務重開後繼續處理，失敗會重試。
  const crews = sybilCrewStore(cfg.sybilCrewFile || null, cfg.deploymentId || cfg.contractAddress);
  const crewWallet = (eventId, role, i) => new Wallet(crewKey(cfg.passSignerKey, cfg.deploymentId || cfg.contractAddress, eventId, role, i), chain.provider);
  let crewTimer = null;
  let crewTicking = false;
  let crewStopped = false;
  function crewOps(ft, eventId) {
    const tokenOf = (rc) => rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === "TicketClaimed").args.tokenId;
    const head = (m) => ft.connect(new NonceManager(crewWallet(eventId, "head", m.i)));
    const buyerOf = (m) => crewWallet(eventId, "buyer", m.i);
    return {
      status: async () => Number(await ft.statusOf(eventId)),
      // 開獎會「就地洗牌」登記佇列：登記時的位置已經不準，要依錢包重新找出開獎後的位置
      async positions() {
        const len = Number(await ft.queueLength(eventId, 0));
        const where = new Map();
        for (let off = 0; off < len; off += 500) {
          (await ft.getQueue(eventId, 0, off, 500)).forEach((en, i) => {
            if (Number(en.assigned) !== 255 && !en.settled && !en.withdrawn) where.set(en.wallet.toLowerCase(), off + i);
          });
        }
        return where;
      },
      claim: async (m, pos) => { const c = head(m); return tokenOf(await (await sendTx(c.claim, [eventId, pos])).wait()); },
      release: async (m, tokenId) => { const c = head(m); return (await sendTx(c.releaseToPool, [tokenId])).wait(); },
      async offer(m, tokenId) { // 鏈下收錢，鏈上只看到 0 元指定轉讓
        const buyer = buyerOf(m);
        if ((await chain.provider.getBalance(buyer.address)) < parseEther("0.001")) await (await sponsor.sendTransaction({ to: buyer.address, value: parseEther("0.002") })).wait();
        const c = head(m);
        await (await sendTx(c.offerToFriend, [tokenId, buyer.address, 0])).wait();
      },
      async accept(m, tokenId) {
        const buyer = buyerOf(m);
        const nullifier = computeNullifier(salt, (await identity.lookup(buyer.address)).did, eventId);
        const expiry = (await chainNow()) + PASS_TTL_SEC;
        const pass = await signPass(signer, { wallet: buyer.address, nullifier, eventId, expiry, chainId: await chain.chainId(), contract: cfg.contractAddress });
        const b = ft.connect(buyer);
        await (await sendTx(b.acceptFriendOffer, [tokenId, nullifier, expiry, pass])).wait();
      },
    };
  }
  async function crewTick() {
    if (crewTicking) return; // 上一輪還沒做完（每輪可能要送很多筆交易）
    crewTicking = true;
    try {
      const ft = new Contract(cfg.contractAddress, cfg.abi || [], chain.provider);
      for (const [eventId, rec] of crews.entries()) {
        if (!unfinishedCrew(rec)) continue;
        const before = rec.state;
        try {
          await stepCrew(rec, crewOps(ft, eventId), () => crews.save());
        } catch (e) {
          log.warn?.(`[demo] 活動 ${eventId} 人頭處理失敗：${e.message}`); // 讀不到鏈上狀態，下一輪再試
        }
        if (before !== rec.state && rec.state === "done") {
          const s = summarizeCrew(rec);
          log.info?.(`[demo] 活動 ${eventId} 開獎後：${s.count} 個人頭中籤 ${s.won} 個，完成 ${s.done} 個${s.failed ? `、失敗 ${s.failed} 個` : ""}`);
        }
      }
    } catch (e) {
      log.warn?.(`[demo] 人頭處理失敗：${e.message}`);
    } finally {
      crewTicking = false;
    }
    if (!crews.entries().some(([, rec]) => unfinishedCrew(rec))) {
      clearInterval(crewTimer);
      crewTimer = null;
    }
  }
  function watchCrews() {
    if (crewTimer || crewStopped) return;
    crewTimer = setInterval(crewTick, cfg.sybilPollMs || 5000);
    crewTimer.unref?.();
  }
  // 測試用：停掉背景處理，模擬服務關掉（之後另建一個實例接手）
  app.locals.stopSybilWatcher = () => {
    crewStopped = true;
    clearInterval(crewTimer);
    crewTimer = null;
  };
  if (demoToolsOn() && crews.entries().some(([, rec]) => unfinishedCrew(rec))) watchCrews(); // 服務重開：繼續處理上次的演練

  // 和 ai/fairticket_ai/redteam.py 的 PROFILES 相同
  const SYBIL_TACTICS = ["baseline", "slow_ring", "exchange_noise", "sweep_ring", "offchain_mules", "entry_key_sale"];
  const sybilMessage = (eventId, ts) => `FairTicket 紅隊演練
活動:${eventId}
時間:${ts}`;
  let sybilBusy = false;
  // POST /v1/demo/link { alt, altSig }：黃牛攻擊實驗室——把小號綁到同一個 ME ID（模擬在 ME Pass 綁子帳戶）。
  // 只在體驗模式（模擬身分）開放；主帳號用標頭簽章、小號在 body 簽同一段文字，證明兩個錢包都在同一人手上。
  // 綁好之後小號申請的通行證會拿到和主帳號相同的匿名代號，合約依代號擋下超買（LimitReached）。
  const linkOn = () => !!(cfg.demoTools && identity.mode === "mock" && typeof identity.link === "function");
  app.post("/v1/demo/link", async (req, res) => {
    if (!linkOn()) return fail(res, "METHOD_NOT_ALLOWED");
    const alt = req.body?.alt;
    if (!isAddress(alt || "") || typeof req.body?.altSig !== "string") return fail(res, "BAD_REQUEST");
    const main = signedBy(req, (ts) => linkMessage(getAddress(alt), ts));
    if (!main) return fail(res, "AUTH_INVALID");
    let altOk = false;
    try {
      altOk = verifyMessage(linkMessage(getAddress(alt), Number(req.get("x-ft-timestamp"))), req.body.altSig).toLowerCase() === alt.toLowerCase();
    } catch {
      altOk = false;
    }
    if (!altOk) return fail(res, "AUTH_INVALID");
    if (main.toLowerCase() === alt.toLowerCase()) return fail(res, "BAD_REQUEST");
    if (over(`link:${main}`, 600_000, 10)) return fail(res, "RATE_LIMITED");
    identity.link(getAddress(alt), main);
    log.info?.(`[lab] 小號 ${short(alt)} 綁到 ${short(main)}`);
    res.json({ ok: true });
  });

  // GET /v1/demo/sybils/:eventId：這場的演練進度（沒有演練過回傳 drill: null）。資料都是鏈上看得到的地址與數量
  // eventStatus 是當下的鏈上狀態：開在別的分頁的風險頁靠它得知已經開獎（背景處理最多晚 5 秒才開始）
  app.get("/v1/demo/sybils/:eventId", async (req, res) => {
    if (!demoToolsOn()) return fail(res, "METHOD_NOT_ALLOWED");
    const eventId = parseEventId(req.params.eventId);
    if (!eventId) return fail(res, "BAD_REQUEST");
    const drill = summarizeCrew(crews.get(eventId));
    if (drill && unfinishedCrew(crews.get(eventId))) {
      try {
        drill.eventStatus = Number(await new Contract(cfg.contractAddress, cfg.abi || [], chain.provider).statusOf(eventId));
      } catch {
        drill.eventStatus = null;
      }
    }
    res.json({ ok: true, drill });
  });
  app.post("/v1/demo/sybils/:eventId", async (req, res) => {
    if (!demoToolsOn()) return fail(res, "METHOD_NOT_ALLOWED");
    if (!(await reserveAllows(res, "METHOD_NOT_ALLOWED"))) return;
    const eventId = parseEventId(req.params.eventId);
    if (!eventId) return fail(res, "BAD_REQUEST");
    const who = signedBy(req, (ts) => sybilMessage(eventId, ts));
    if (!who) return fail(res, "AUTH_INVALID");
    const tactic = SYBIL_TACTICS.includes(req.body?.tactic) ? req.body.tactic : "baseline";
    const prev = crews.get(eventId);
    if (prev?.members.length && prev.tactic !== tactic) return fail(res, "SYBIL_TACTIC_USED", prev.tactic);
    if (sybilBusy || over("sybil", 600_000, 6)) return fail(res, "RATE_LIMITED");
    sybilBusy = true;
    try {
      const organizer = await eventExists(eventId);
      if (!organizer) return fail(res, "EVENT_NOT_FOUND");
      if (organizer.toLowerCase() !== who.toLowerCase()) return fail(res, "NOT_ORGANIZER");
      const ft = new Contract(cfg.contractAddress, cfg.abi, chain.provider);
      const [[info], status, zones] = await Promise.all([ft.getEventInfo(eventId), ft.statusOf(eventId), ft.getZones(eventId)]);
      // 多票區抽選也可以：人頭一律只填第一志願「票區 0」（register 等於 registerZones(0, 不選)），付票區 0 的票價（抽選沒有無障礙席）
      if (Number(info.mode) !== 0 || Number(status) !== 1 || !zones.length) return fail(res, "BAD_REQUEST", "需要登記中的抽選活動");
      const n = Math.min(Math.max(Number(req.body?.count) || 10, 3), 15);
      const rec = prev?.members.length ? prev : newCrewRecord(tactic);
      // 先保留序號再轉帳：演練中途失敗時，下次不會重複用到已經收過錢或登記過的錢包
      const first = rec.next;
      rec.next += n;
      crews.set(eventId, rec);
      crews.save();
      const price = zones[0].price;
      const gas = parseEther("0.0015"); // 「剛好票價＋手續費」：落在 AI 判定的 0.002 容許範圍內
      // 金額不固定：多 0.003–0.01（超出 AI 的容許範圍）；取到小數第 8 位，ME 測試網的金額要是 10^10 wei 的整數倍
      const amount = () => (tactic === "baseline" ? price + gas : price + gas + parseEther((0.003 + Math.random() * 0.007).toFixed(8)));
      const fresh = () => Wallet.createRandom().connect(chain.provider);
      const heads = Array.from({ length: n }, (_, k) => crewWallet(eventId, "head", first + k));
      const amounts = heads.map(amount);
      const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
      async function pay(from, list) {
        let nonce = from === sponsor ? null : await from.getNonce(); // 平台錢包由 NonceManager 管流水號
        const txs = [];
        for (const [to, value] of list) txs.push(await from.sendTransaction({ to, value, ...(nonce === null ? {} : { nonce: nonce++ }) }));
        await Promise.all(txs.map((t) => t.wait()));
      }
      let boss = null;
      if (tactic === "baseline") { // 平台 → 金主 → 每個人頭
        boss = fresh();
        await pay(sponsor, [[boss.address, sum(amounts) + gas * 2n]]);
        await pay(boss, heads.map((h, i) => [h.address, amounts[i]]));
      } else if (tactic === "slow_ring") { // 平台 → 金主 → 3 個中間錢包 → 人頭（分層注資）
        boss = fresh();
        const mids = [fresh(), fresh(), fresh()];
        const share = mids.map((_, k) => sum(amounts.filter((_, i) => i % 3 === k)) + gas);
        await pay(sponsor, [[boss.address, sum(share) + gas * 4n]]);
        await pay(boss, mids.map((m, k) => [m.address, share[k]]));
        await Promise.all(mids.map((m, k) => pay(m, heads.map((h, i) => [h, i]).filter(([, i]) => i % 3 === k).map(([h, i]) => [h.address, amounts[i]]))));
      } else { // 其他手法：每個人頭各自從平台錢包（等同交易所）入金，沒有共同金主
        await pay(sponsor, heads.map((h, i) => [h.address, amounts[i]]));
      }
      const chainId = await chain.chainId();
      const expiry = (await chainNow()) + PASS_TTL_SEC;
      const sent = await Promise.all(heads.map(async (h) => {
        const id = await identity.lookup(h.address);
        const nullifier = computeNullifier(salt, id.did, eventId);
        const pass = await signPass(signer, { wallet: h.address, nullifier, eventId, expiry, chainId, contract: cfg.contractAddress });
        const c = ft.connect(h);
        return sendTx(c.register, [eventId, nullifier, expiry, pass], { value: price });
      }));
      const rcs = await Promise.all(sent.map((t) => t.wait()));
      // 登記成功就記下來：之後的資金回收失敗也不影響開獎後的自動領票
      rec.members.push(...heads.map((h, k) => ({ i: first + k, address: h.address, stage: "registered" })));
      rec.funder = boss?.address || rec.funder;
      rec.txs.push(...rcs.map((r) => r.hash));
      crews.save();
      watchCrews();
      if (tactic === "sweep_ring") { // 登記後把剩下的錢轉回同一個回收錢包（真實黃牛多半在活動後才做，這裡當場做）
        const collector = rec.collector || fresh().address; // 同一場再加人頭時轉回同一個錢包
        const unit = 10n ** 10n;
        await Promise.all(heads.map(async (h) => {
          const left = (await chain.provider.getBalance(h.address)) - parseEther("0.001");
          if (left > 0n) await (await h.sendTransaction({ to: collector, value: left - (left % unit), nonce: 1 })).wait(); // 登記是第 0 筆；不查鏈上流水號（provider 會快取 250 毫秒）
        }));
        rec.collector = collector;
        crews.save();
      }
      log.info?.(`[demo] 活動 ${eventId} 紅隊演練（${tactic}）：${boss ? `金主 ${boss.address} → ` : ""}${n} 個人頭`);
      res.json({ ok: true, tactic, funder: boss?.address || null, collector: rec.collector, wallets: heads.map((h) => h.address), txs: rcs.map((r) => r.hash), drill: summarizeCrew(rec) });
    } catch (e) {
      log.warn?.(`[demo] 紅隊演練失敗：${e.message}`);
      fail(res, "CHAIN_UNAVAILABLE");
    } finally {
      sybilBusy = false;
    }
  });

  app.post("/v1/relay", async (req, res) => {
    if (!relayer) return fail(res, "RELAY_DISABLED");
    if (!(await reserveAllows(res, "RELAY_DISABLED"))) return;
    const action = parseAction(req.body?.action || {});
    const sig = req.body?.sig;
    if (!action || typeof sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return fail(res, "BAD_REQUEST");
    let who;
    try {
      who = recoverSigner(action, sig, { chainId: await chain.chainId(), contract: cfg.contractAddress });
    } catch {
      return fail(res, "AUTH_INVALID");
    }
    // 期限不能太長（簽章外流時的影響範圍）；每個簽章者每分鐘最多 10 次
    const chainTime = await chainNow();
    if (action.deadline < BigInt(chainTime) || action.deadline > BigInt(chainTime + MAX_DEADLINE_SEC)) return fail(res, "AUTH_INVALID");
    const t = Date.now();
    const recent = (relayHits.get(who) || []).filter((x) => t - x < 60_000);
    recent.push(t);
    relayHits.set(who, recent);
    if (recent.length > 10) return fail(res, "RATE_LIMITED");
    try {
      const r = await relayer.execute(action, sig);
      log.info?.(`[relay] ${who} 操作 ${action.kind}`);
      res.json({ ok: true, ...r });
    } catch (e) {
      if (e.code === "RELAY_REJECTED") return fail(res, "RELAY_REJECTED", e.revert || undefined);
      log.warn?.(`[relay] 失敗：${e.message}`);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // ── 申訴（被取消票券的持票人 ↔ 主辦方）：內容不公開，只公開件數 ──
  /** 驗證錢包簽章（時效 ADMIN_SIG_TTL）；回傳簽章者地址或 null */
  function signedBy(req, message) {
    const address = req.get("x-ft-address");
    const ts = Number(req.get("x-ft-timestamp"));
    const sig = req.get("x-ft-signature");
    if (!isAddress(address || "") || !sig || !ts || Math.abs(now() - ts) > ADMIN_SIG_TTL) return null;
    try {
      const who = verifyMessage(message(ts), sig);
      return who.toLowerCase() === address.toLowerCase() ? getAddress(who) : null;
    } catch {
      return null;
    }
  }
  const parseTokenId = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };

  // POST /v1/appeals/:eventId/:tokenId  { message }：持票人提出（或在回覆前修改）申訴
  app.post("/v1/appeals/:eventId/:tokenId", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    const tokenId = parseTokenId(req.params.tokenId);
    const message = req.body?.message;
    if (!eventId || !tokenId || typeof message !== "string" || !message.trim() || message.length > 500) return fail(res, "BAD_REQUEST");
    const who = signedBy(req, (ts) => appealMessage(eventId, tokenId, ts, message));
    if (!who) return fail(res, "AUTH_INVALID");
    try {
      const rev = await chain.findRevocation(eventId, tokenId, who);
      if (!rev || rev.wallet.toLowerCase() !== who.toLowerCase()) return fail(res, "NOT_REVOKED");
      const r = await store.upsertAppeal({ event_id: eventId, token_id: tokenId, wallet: who.toLowerCase(), reason_code: rev.reasonCode, message: message.trim() });
      if (r.conflict) return fail(res, "APPEAL_CLOSED");
      log.info?.(`[appeal] 活動 ${eventId} 票號 ${tokenId}`);
      res.json({ ok: true });
    } catch (e) {
      log.warn?.(`[appeal] 失敗：${e.message}`);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // POST /v1/appeals/mine：持票人查自己的申訴與回覆
  app.post("/v1/appeals/mine", async (req, res) => {
    const who = signedBy(req, myAppealsMessage);
    if (!who) return fail(res, "AUTH_INVALID");
    res.json({ appeals: await store.listAppeals({ wallet: who }) });
  });

  // GET /v1/appeals/:eventId/stats：公開的件數（透明度報告）
  app.get("/v1/appeals/:eventId/stats", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    if (!eventId) return fail(res, "BAD_REQUEST");
    const list = await store.listAppeals({ eventId });
    res.json({ total: list.length, replied: list.filter((a) => a.status === "replied").length });
  });

  // GET /v1/appeals/:eventId：主辦方查看申訴內容
  app.get("/v1/appeals/:eventId", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    if (!eventId) return fail(res, "BAD_REQUEST");
    const who = signedBy(req, (ts) => organizerAppealsMessage(eventId, ts));
    if (!who) return fail(res, "AUTH_INVALID");
    try {
      const organizer = await eventExists(eventId);
      if (!organizer) return fail(res, "EVENT_NOT_FOUND");
      if (organizer.toLowerCase() !== who.toLowerCase()) return fail(res, "NOT_ORGANIZER");
      res.json({ appeals: await store.listAppeals({ eventId }) });
    } catch {
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // POST /v1/appeals/:eventId/:tokenId/reply  { reply }：主辦方回覆
  app.post("/v1/appeals/:eventId/:tokenId/reply", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    const tokenId = parseTokenId(req.params.tokenId);
    const reply = req.body?.reply;
    if (!eventId || !tokenId || typeof reply !== "string" || !reply.trim() || reply.length > 500) return fail(res, "BAD_REQUEST");
    const who = signedBy(req, (ts) => replyMessage(eventId, tokenId, ts, reply));
    if (!who) return fail(res, "AUTH_INVALID");
    try {
      const organizer = await eventExists(eventId);
      if (!organizer) return fail(res, "EVENT_NOT_FOUND");
      if (organizer.toLowerCase() !== who.toLowerCase()) return fail(res, "NOT_ORGANIZER");
      // C-12：指定申訴錢包；舊客戶端省略時，只能選唯一一筆。
      let wallet = req.body.wallet;
      if (wallet !== undefined && !isAddress(wallet || "")) return fail(res, "BAD_REQUEST");
      if (wallet === undefined) {
        const appeals = (await store.listAppeals({ eventId })).filter((a) => Number(a.token_id) === tokenId);
        if (appeals.length > 1) return fail(res, "BAD_REQUEST");
        if (!appeals.length) return fail(res, "APPEAL_NOT_FOUND");
        wallet = appeals[0].wallet;
      }
      const row = await store.replyAppeal(eventId, tokenId, reply.trim(), wallet);
      if (!row) return fail(res, "APPEAL_NOT_FOUND");
      res.json({ ok: true });
    } catch {
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // ── POST /v1/gate/:eventId/session ── CK-5：驗票手機備份待補送清單（只有票號與掃描時間）
  app.post("/v1/gate/:eventId/session", async (req, res) => {
    const eventId = parseEventId(req.params.eventId);
    const address = req.get("x-ft-address");
    const ts = Number(req.get("x-ft-timestamp"));
    const sig = req.get("x-ft-signature");
    const { deviceId, pending } = req.body || {};
    if (!eventId || !isAddress(address || "") || !sig || !ts || typeof deviceId !== "string" || deviceId.length > 64 || !Array.isArray(pending) || pending.length > 2000) {
      return fail(res, "BAD_REQUEST");
    }
    const clean = pending.map((x) => ({ tokenId: Number(x?.tokenId), scannedAt: Number(x?.scannedAt) }));
    if (clean.some((x) => !Number.isSafeInteger(x.tokenId) || !Number.isSafeInteger(x.scannedAt))) return fail(res, "BAD_REQUEST");
    if (Math.abs(now() - ts) > ADMIN_SIG_TTL) return fail(res, "AUTH_INVALID");
    let gate;
    try {
      gate = verifyMessage(gateMessage(eventId, ts), sig);
    } catch {
      return fail(res, "AUTH_INVALID");
    }
    if (gate.toLowerCase() !== address.toLowerCase()) return fail(res, "AUTH_INVALID");
    try {
      if (!(await chain.isGate(eventId, gate))) return fail(res, "NOT_GATE");
      await store.saveGateSession({ event_id: eventId, gate_wallet: gate.toLowerCase(), device_id: deviceId, pending_checkins: clean });
      res.json({ ok: true, pending: clean.length });
    } catch (e) {
      log.warn?.(`[gate] 備份失敗：${e.message}`);
      fail(res, "CHAIN_UNAVAILABLE");
    }
  });

  // 錯誤處理：請求格式錯誤回 400，其餘（資料庫、節點）回「網路忙碌」，不讓服務因單一請求結束
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.status >= 400 && err.status < 500) return fail(res, "BAD_REQUEST");
    log.warn?.(`[api] ${req.method} ${req.path} 失敗：${err.message}`);
    fail(res, "CHAIN_UNAVAILABLE");
  });

  return app;
}

const gateMessage = (eventId, ts) => `FairTicket 驗票同步\n活動:${eventId}\n時間:${ts}`;
// 申訴相關簽章訊息（web/src/lib/api.js 要用相同格式）
const hashText = (t) => keccak256(toUtf8Bytes(t));
const appealMessage = (eventId, tokenId, ts, message) => `FairTicket 申訴\n活動:${eventId}\n票號:${tokenId}\n時間:${ts}\n內容:${hashText(message)}`;
const replyMessage = (eventId, tokenId, ts, reply) => `FairTicket 申訴回覆\n活動:${eventId}\n票號:${tokenId}\n時間:${ts}\n內容:${hashText(reply)}`;
const organizerAppealsMessage = (eventId, ts) => `FairTicket 申訴管理\n活動:${eventId}\n時間:${ts}`;
const myAppealsMessage = (ts) => `FairTicket 我的申訴\n時間:${ts}`;

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** 黃牛攻擊實驗室：主帳號與小號都簽這段文字（web/src/lib/api.js 相同） */
const linkMessage = (alt, ts) => `FairTicket 綁定小號
小號:${alt}
時間:${ts}`;
const imageMessage = (eventId, ts, hash) => `FairTicket 上傳圖片\n活動:${eventId}\n時間:${ts}\n檔案:${hash}`;
/** 用檔頭判斷圖片格式，不相信瀏覽器給的類型 */
function imageType(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}
/** 圖片網址：https、本服務記憶體模式提供的 /v1/images/…，或網站內建的示範座位圖 /seatmaps/… */
const okImageUrl = (u) =>
  u === "" || /^https:\/\/\S+$/.test(u) || /^\/v1\/images\/[0-9a-f]{24}\.(jpg|png|webp)$/.test(u) || /^\/seatmaps\/[a-z0-9-]{1,40}\.(svg|png|webp)$/.test(u);

function metaMessage(eventId, ts, meta) {
  return `FairTicket 活動資訊\n活動:${eventId}\n時間:${ts}\n內容:${keccak256(toUtf8Bytes(JSON.stringify(meta)))}`;
}

const META_LIMITS = { title: 80, description: 2000, venue: 120, organizer_name: 60, poster_url: 500, notice: 2000, seatmap_url: 500 };
const MAX_SECTIONS = 6, MAX_SECTION_IMAGES = 4;
const MAX_GALLERY = 12; // 活動相簿最多 12 張
// 活動分類（與 web/src/lib/categories.js、supabase/schema.sql 第九版一致）；空字串＝未分類
const CATEGORIES = ["", "concert", "theatre", "exhibition", "sports", "talk", "other"];
const MAX_ZONES = 254; // 與合約一致：分批搶購最多 254 區（抽選 16 區由合約把關）
const MAX_AREAS = 300, MAX_AREA_TOTAL = 2000; // 系統配區：一個票區最多 300 個小區，整場最多 2000 個
function sanitizeMeta(meta) {
  const out = {};
  for (const [k, max] of Object.entries(META_LIMITS)) {
    const v = meta[k] ?? "";
    if (typeof v !== "string" || v.length > max) return null;
    out[k] = v.trim();
  }
  if (!out.title) return null;
  if (!okImageUrl(out.poster_url) || !okImageUrl(out.seatmap_url)) return null;
  // 分段文案（KKTIX 式：演出陣容、交通資訊…）：純文字＋最多 4 張圖，不接受 HTML
  const sections = meta.sections ?? [];
  if (!Array.isArray(sections) || sections.length > MAX_SECTIONS) return null;
  out.sections = [];
  for (const s of sections) {
    const title = typeof s?.title === "string" ? s.title.trim() : "";
    const text = typeof s?.text === "string" ? s.text.trim() : "";
    const images = Array.isArray(s?.images) ? s.images : [];
    if (!title || title.length > 20 || text.length > 3000 || images.length > MAX_SECTION_IMAGES) return null;
    if (images.some((u) => typeof u !== "string" || !u || u.length > 500 || !okImageUrl(u))) return null;
    out.sections.push({ title, text, images });
  }
  // 分類與活動相簿
  const category = meta.category ?? "";
  if (!CATEGORIES.includes(category)) return null;
  out.category = category;
  const gallery = meta.gallery ?? [];
  if (!Array.isArray(gallery) || gallery.length > MAX_GALLERY) return null;
  if (gallery.some((u) => typeof u !== "string" || !u || u.length > 500 || !okImageUrl(u))) return null;
  out.gallery = gallery;
  // 票區名稱與顏色（價格與張數以鏈上為準，這裡只存顯示用資訊）
  const zones = meta.zones ?? [];
  if (!Array.isArray(zones) || zones.length > MAX_ZONES) return null;
  out.zones = [];
  let areaTotal = 0;
  for (const z of zones) {
    const name = typeof z?.name === "string" ? z.name.trim() : "";
    const color = typeof z?.color === "string" ? z.color : "";
    const note = typeof z?.note === "string" ? z.note.trim() : "";
    if (!name || name.length > 20 || (color && !/^#[0-9a-fA-F]{6}$/.test(color)) || note.length > 80) return null;
    // 視線受限揭露（消基會建議）：購買前必須讓消費者知道
    const zone = { name, color };
    if (z?.obstructed === true) Object.assign(zone, { obstructed: true, note });
    // 粉絲挑區：所屬價位名稱
    if (z?.tier !== undefined && z?.tier !== "") {
      if (typeof z.tier !== "string" || !z.tier.trim() || z.tier.trim().length > 20) return null;
      zone.tier = z.tier.trim();
    }
    // 系統配區：依序配到的小區與張數（張數加總應等於鏈上張數，由前端建立時保證；對不上時票上只顯示票區名與座號）
    if (z?.areas !== undefined) {
      if (!Array.isArray(z.areas) || z.areas.length > MAX_AREAS) return null;
      areaTotal += z.areas.length;
      const areas = [];
      for (const a of z.areas) {
        const an = typeof a?.name === "string" ? a.name.trim() : "";
        if (!an || an.length > 20 || !Number.isInteger(a?.seats) || a.seats < 1 || a.seats > 1_000_000) return null;
        areas.push({ name: an, seats: a.seats });
      }
      if (areas.length) zone.areas = areas;
    }
    out.zones.push(zone);
  }
  if (areaTotal > MAX_AREA_TOTAL) return null;
  return out;
}

module.exports = { createApp, linkMessage, imageMessage, metaMessage, gateMessage, appealMessage, replyMessage, organizerAppealsMessage, myAppealsMessage, rpcAllowed, PASS_TTL_SEC };
