// G1 驗票掃描、G2 驗票結果（CK-2～CK-5）
// 驗簽在手機本機完成、只讀鏈上狀態，2 秒內出結果；核銷交易在背景送出。
// CK-5 離線模式：事先把這場的票券名單存在手機；離線時用名單驗證放行、排入「待補送」，恢復連線後用 checkInLate 補送。
// 離線分流（E-11）：設定「第幾號入口／共幾個入口」後，離線時只放行分配給本入口的票號，避免同一張票在兩個入口各放行一次。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Html5Qrcode } from "html5-qrcode";
import { Link } from "react-router-dom";
import { useApp, useLoad } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { loadAllEvents, loadTickets, queryLogs, seatLabel } from "../lib/chain";
import { syncGateSession } from "../lib/api";
import { decodeEntryCode, recoverEntryHolder, windowOf } from "../lib/signing";
import { normalizeLanes, offlineLaneAllows, offlineLaneOf } from "../lib/gate";
import { errorName, explainError } from "../lib/errors";
import { TxButton, ErrorBox, Loading, NeedAccount } from "../components/ui";
import Mascot from "../components/Mascot";
import { CountUp } from "../lib/motion";

export default function GateScan() {
  const { address, cfg, isLocal } = useApp();
  const demo = !isLocal && cfg?.identityMode === "mock";
  return (
    <div className="page narrow">
      <h1>驗票</h1>
      {!address && demo ? <DemoGateGuide /> : (
        <NeedAccount text="請先在右上角選擇驗票人員帳號" role={null}>
          <Content />
        </NeedAccount>
      )}
    </div>
  );
}

/** 體驗模式的驗票教學：示範活動是平台錢包建立的，體驗錢包沒有權限，要自己建一場才能從頭到尾體驗 */
function DemoGateGuide() {
  return (
    <div className="card">
      <h2>怎麼體驗驗票</h2>
      <p className="muted">
        只有活動的主辦方能授權驗票人員。首頁的示範活動是平台建立的，你的體驗錢包沒有權限驗它們的票，
        所以要自己建一場小活動，從賣票到驗票完整走一次，大約 3 分鐘。
      </p>
      <ol style={{ paddingLeft: "1.4em", lineHeight: 1.8 }}>
        <li>右上角「選擇帳號」→「＋ 建立主辦方錢包」（會自動領測試幣）。</li>
        <li>到 <Link to="/org/new">主辦方 → 建立活動</Link>：售票方式選「分批搶購」，把「開賣時間」改成 2 分鐘後，其他照預設，按建立。</li>
        <li>回到這一頁，在活動旁按「授權自己驗票」。</li>
        <li>右上角「＋ 建立粉絲錢包」，回售票網站買這場活動的票（開賣時間到了才能買）。</li>
        <li>到「我的票券」打開這張票，點「入場碼文字」展開並複製。</li>
        <li>右上角切回主辦方錢包，回到這一頁，把入場碼貼到下方「或貼上入場碼文字」，按「驗證」。</li>
      </ol>
      <p className="hint">入場碼每 30 秒更新一次，複製後約 1 分鐘內要貼上，過期就回粉絲錢包重新複製。也可以用另一支手機登入主辦方錢包，直接用相機掃 QR code。</p>
    </div>
  );
}

function Content() {
  const { contract, provider, signer, address, cfg, chainNow, send, isLocal } = useApp();
  const demo = !isLocal && cfg?.identityMode === "mock";
  const [eventId, setEventId] = useState(null);
  const [result, setResult] = useState(null);
  const [log, setLog] = useState([]);
  const [manual, setManual] = useState("");
  const [camera, setCamera] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [forceOffline, setForceOffline] = useState(false);
  const [snapshot, setSnapshot] = useState(null); // { at, tickets: { [tokenId]: { owner, used, inPool } } }
  const [pending, setPending] = useState([]);
  const [syncing, setSyncing] = useState(false);
  const [lanes, setLanes] = useState({ lane: 1, lanes: 1 }); // 離線分流：第幾號入口／共幾個入口（1＝不分流）
  const [gasLow, setGasLow] = useState(false); // 驗票錢包付不出手續費
  const [retryReason, setRetryReason] = useState(null); // 待補送最近一次失敗的原因
  const [alerts, setAlerts] = useState([]); // 已放行但被合約拒絕的票：鏈上仍是未使用，要讓驗票員看到
  const addAlert = (text) => setAlerts((a) => [text, ...a.filter((x) => x !== text)].slice(0, 5));
  const seen = useRef(new Set());
  const seenHolders = useRef(new Set()); // 一人一張入場：已放行的持票人（匿名代號）
  const busy = useRef(false);
  const pendingRef = useRef([]);
  pendingRef.current = pending;
  const offline = forceOffline || !online;
  const store = useMemo(() => (eventId ? gateStore(cfg, eventId) : null), [cfg, eventId]);

  // 載入這場活動的離線名單與待補送清單（存在手機）
  useEffect(() => {
    if (!store) return;
    setSnapshot(store.get("snapshot"));
    setPending(store.get("pending") || []);
    seen.current = new Set(store.get("seen") || []);
    seenHolders.current = new Set(store.get("seenHolders") || []);
    const l = store.get("lanes");
    setLanes(l ? normalizeLanes(l.lane, l.lanes) : { lane: 1, lanes: 1 });
  }, [store]);
  const saveLanes = (lane, total) => {
    const v = normalizeLanes(lane, total);
    setLanes(v);
    store?.set("lanes", v);
  };

  // 連線時每 60 秒更新票券名單
  const refreshSnapshot = useCallback(async () => {
    if (!store || offline) return;
    try {
      const all = await loadTickets(contract);
      const tickets = {};
      for (const t of all) if (t.eventId === eventId) tickets[t.tokenId] = { owner: t.owner, used: t.used, inPool: t.inPool, holder: t.holder, zone: t.zone, seat: t.seat, companion: t.companion };
      const snap = { at: Date.now(), tickets };
      store.set("snapshot", snap);
      setSnapshot(snap);
    } catch {
      /* 網路不穩：沿用舊名單 */
    }
  }, [store, offline, contract, eventId]);
  useEffect(() => {
    refreshSnapshot();
    const t = setInterval(refreshSnapshot, 60000);
    return () => clearInterval(t);
  }, [refreshSnapshot]);

  const savePending = useCallback((list) => {
    pendingRef.current = list;
    setPending(list);
    store?.set("pending", list);
  }, [store]);

  // 驗票錢包要有少量 MEC 才能把核銷寫上鏈。2026-12-03 線上真實模式：驗票錢包餘額 0，
  // 畫面顯示通過、背景核銷卻全部失敗，鏈上票券仍是未使用，驗過的票還能轉讓。
  const checkGas = useCallback(async () => {
    if (offline || !provider || !address) return;
    try {
      const [bal, fee] = await Promise.all([provider.getBalance(address), provider.getFeeData()]);
      const need = (fee.gasPrice ?? fee.maxFeePerGas ?? 0n) * 400000n; // 約一筆核銷
      setGasLow(bal === 0n || bal < need);
    } catch {
      /* 讀不到餘額就不提醒 */
    }
  }, [offline, provider, address]);
  useEffect(() => {
    checkGas();
    const t = setInterval(checkGas, 60000);
    return () => clearInterval(t);
  }, [checkGas]);

  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const metaOf = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    // mine：已授權且抽選完成，可以掃碼
    // own：自己主辦、還沒授權自己（體驗模式通常只有一個錢包，主辦方兼驗票；任何階段都能先授權）
    // waiting：已授權，但活動還沒抽選完成（合約只在 Drawn 狀態接受核銷）
    const mine = [], own = [], waiting = [];
    const me = address.toLowerCase();
    for (const e of events) {
      if (e.status === "Cancelled") continue;
      const item = { ...e, meta: metaOf[e.id], title: metaOf[e.id]?.title };
      const isGate = await contract.isGate(e.id, address);
      if (isGate && e.status === "Drawn") mine.push(item);
      else if (isGate) waiting.push(item);
      else if (e.organizer?.toLowerCase() === me) own.push(item);
    }
    mine.own = own;
    mine.waiting = waiting;
    return mine;
  }, [address]);
  const selfGate = (e) => send((c) => c.setGate(e.id, address, true), { success: `已授權這個錢包驗票：${e.title || `活動 #${e.id}`}` });
  const name = (e) => e.title || `活動 #${e.id}`;
  const ownCard = (data?.own?.length > 0 || data?.waiting?.length > 0) && (
    <div className="card">
      {data.own.length > 0 && (
        <>
          <p className="muted" style={{ marginTop: 0 }}>你是下列活動的主辦方。主辦方錢包也可以兼任驗票人員，授權後就能用這個錢包核銷入場碼（會送出一筆交易）。</p>
          <ul className="list small">
            {data.own.map((e) => (
              <li key={e.id} className="row between">
                <span>{name(e)}</span>
                <TxButton className="btn small" onClick={() => selfGate(e)}>授權自己驗票</TxButton>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.waiting.length > 0 && (
        <>
          <p className="muted" style={{ marginTop: data.own.length ? 16 : 0 }}>已授權驗票、但還沒抽選完成的活動（抽選完成後才能掃碼；分批搶購的活動開賣後即可）：</p>
          <ul className="list small">
            {data.waiting.map((e) => <li key={e.id}>{name(e)}</li>)}
          </ul>
        </>
      )}
    </div>
  );

  const { data: count } = useLoad(async () => (eventId ? (await queryLogs(contract, contract.filters.CheckedIn(eventId), cfg.deployBlock)).length : 0), [eventId]);

  // 記住上次驗的活動（重新整理或換頁回來不用再選一次）
  const lastKey = `fairticket.gate.last.${cfg?.deploymentId || cfg?.contract}`;
  useEffect(() => {
    if (!data?.length || eventId) return;
    const last = Number(localStorage.getItem(lastKey));
    setEventId(data.some((e) => e.id === last) ? last : data[0].id);
  }, [data, eventId, lastKey]);
  useEffect(() => { if (eventId) localStorage.setItem(lastKey, String(eventId)); }, [eventId, lastKey]);
  const evObj = data?.find((e) => e.id === eventId) || null;
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  const verify = useCallback(async (text) => {
    if (busy.current) return;
    busy.current = true;
    const t0 = performance.now();
    const done = (ok, why, extra = {}) => {
      const ms = Math.round(performance.now() - t0);
      const r = { ok, why, ms, at: new Date().toLocaleTimeString("zh-TW", { hour12: false }), ...extra };
      setResult(r);
      setLog((l) => [r, ...l].slice(0, 20));
      setTimeout(() => { setResult(null); busy.current = false; }, 2200);
    };
    try {
      const code = decodeEntryCode(text);
      if (!code) return done(false, "不是 FairTicket 入場碼");
      if (code.chainId !== cfg.chainId) return done(false, "入場碼不屬於這個網路");
      const nowWin = windowOf(chainNow());
      if (Math.abs(code.window - nowWin) > 1) return done(false, "入場碼已過期（可能是截圖）", { tokenId: code.tokenId });
      const { holder, why } = recoverEntryHolder(code, { chainId: cfg.chainId, contract: cfg.contract, now: chainNow() });
      if (!holder) return done(false, why, { tokenId: Number(code.tokenId) });
      const tokenId = Number(code.tokenId);
      let t = null, owner = null;
      if (!offline) {
        try {
          [t, owner] = await Promise.all([contract.tickets(code.tokenId), contract.ownerOf(code.tokenId).catch(() => null)]);
        } catch {
          t = null; // 讀鏈失敗：改用離線名單
        }
      }
      if (!t) {
        const snap = snapshot?.tickets?.[tokenId];
        if (!snapshot) return done(false, "離線且沒有票券名單，無法驗證", { tokenId });
        if (!snap) return done(false, "不是這場活動的票（離線名單）", { tokenId });
        if (!offlineLaneAllows({ tokenId, companion: snap.companion }, lanes.lane, lanes.lanes)) {
          return done(false, `離線中，這張票請到 ${offlineLaneOf(tokenId, lanes.lanes)} 號入口`, { tokenId });
        }
        if (snap.used || seen.current.has(tokenId)) return done(false, "這張票已經使用過了", { tokenId });
        if (snap.inPool) return done(false, "這張票已被釋出，不能入場", { tokenId });
        if (holder.toLowerCase() !== snap.owner.toLowerCase()) return done(false, "出示者不是持票人", { tokenId });
        if (evObj?.onePerHolder && !snap.companion && snap.holder && seenHolders.current.has(snap.holder)) return done(false, "這位持票人已經入場過了（本場一人一張）", { tokenId });
        seen.current.add(tokenId);
        store.set("seen", [...seen.current]);
        if (snap.holder && !snap.companion) rememberHolder(snap.holder);
        savePending([...pendingRef.current, { text: String(text).trim(), tokenId, scannedAt: Date.now() }]);
        return done(true, `${seatText(snap, tokenId)}（離線放行）`, { tokenId, chain: "queued" });
      }
      if (Number(t.eventId) !== eventId) {
        // 掃到自己也能驗的另一場活動：直接切過去，請對方再出示一次（不用回頭找下拉選單）
        const other = data.find((e) => e.id === Number(t.eventId));
        if (other) {
          setEventId(other.id);
          return done(false, `這是「${other.title || `活動 #${other.id}`}」的票，已切換到這場，請再掃一次`, { tokenId });
        }
        return done(false, "不是這場活動的票", { tokenId });
      }
      if (t.used || seen.current.has(tokenId)) return done(false, "這張票已經使用過了", { tokenId });
      if (t.inPool) return done(false, "這張票已被釋出，不能入場", { tokenId });
      if (!owner || holder.toLowerCase() !== owner.toLowerCase()) return done(false, "出示者不是持票人", { tokenId });
      if (evObj?.onePerHolder && !t.companion && (seenHolders.current.has(t.holder) || (await contract.entered(eventId, t.holder)))) {
        return done(false, "這位持票人已經入場過了（本場一人一張）", { tokenId });
      }
      seen.current.add(tokenId);
      store?.set("seen", [...seen.current]);
      if (!t.companion) rememberHolder(t.holder);
      done(true, seatText({ zone: Number(t.zone), seat: Number(t.seat), companion: t.companion }, tokenId), { tokenId, chain: "pending" });
      // 背景核銷：失敗不能只在紀錄裡標一下（鏈上仍是未使用，票還能轉讓、退票）
      const mark = (chain) => setLog((l) => l.map((x) => (x.tokenId === tokenId && x.ok ? { ...x, chain } : x)));
      const gate = contract.connect(signer);
      (code.v === 2
        ? gate.checkInDelegated(code.tokenId, code.window, code.entryKey, code.validUntil, code.auth, code.sig)
        : gate.checkIn(code.tokenId, code.window, code.sig))
        .then((tx) => tx.wait())
        .then(() => mark("done"))
        .catch((e) => {
          const name = errorName(e, contract.interface);
          if (name === "TicketUsed") return mark("dup");
          if (name) {
            mark("failed");
            return addAlert(`票券 #${tokenId} 已放行，但核銷被拒（${explainError(e, contract.interface)}），鏈上仍是未使用`);
          }
          // 錢包拒絕、餘額不足、網路問題：排入待補送，每 15 秒重試到寫上鏈為止
          savePending([...pendingRef.current, { text: String(text).trim(), tokenId, scannedAt: Date.now(), retry: true }]);
          mark("queued");
          setRetryReason(chainFailReason(e, contract.interface));
          checkGas();
        });
    } catch (e) {
      console.error(e);
      done(false, "讀取失敗，請再掃一次");
    }
  }, [cfg, chainNow, contract, signer, eventId, offline, snapshot, store, savePending, evObj, lanes, checkGas, data]); // eslint-disable-line react-hooks/exhaustive-deps

  function rememberHolder(h) {
    seenHolders.current.add(h);
    store?.set("seenHolders", [...seenHolders.current]);
  }
  /** 通過畫面顯示座位，例如「搖滾區 012 號 · #15」 */
  function seatText(t, tokenId) {
    return evObj && t?.seat ? `${seatLabel(evObj.meta, evObj, t)} · #${tokenId}` : `票券 #${tokenId}`;
  }

  // 恢復連線後補送（CK-5）：重複入場（TicketUsed）列為警示，網路錯誤保留在清單稍後再試
  const flushing = useRef(false);
  const flush = useCallback(async () => {
    if (offline || flushing.current || !pendingRef.current.length) return;
    flushing.current = true;
    setSyncing(true);
    const gate = contract.connect(signer);
    const left = [];
    const now = () => new Date().toLocaleTimeString("zh-TW", { hour12: false });
    for (const item of pendingRef.current) {
      const code = decodeEntryCode(item.text);
      try {
        const tx = code.v === 2
          ? await gate.checkInLateDelegated(code.tokenId, code.window, code.entryKey, code.validUntil, code.auth, code.sig)
          : await gate.checkInLate(code.tokenId, code.window, code.sig);
        await tx.wait();
        setLog((l) => [{ ok: true, why: `票券 #${item.tokenId} 補送上鏈`, ms: 0, at: now(), chain: "done" },
          ...l.map((x) => (x.tokenId === item.tokenId && x.ok && x.chain === "queued" ? { ...x, chain: "done" } : x))].slice(0, 20));
      } catch (e) {
        const name = errorName(e, contract.interface);
        if (!name) {
          left.push(item); // 網路問題、錢包拒絕、餘額不足：稍後再試
          setRetryReason(chainFailReason(e, contract.interface));
          continue;
        }
        if (name === "TicketUsed" && item.retry) {
          // 線上核銷其實已經上鏈（只是當時沒等到結果）：不算重複入場
          setLog((l) => l.map((x) => (x.tokenId === item.tokenId && x.ok && x.chain === "queued" ? { ...x, chain: "done" } : x)));
          continue;
        }
        const why = name === "TicketUsed" ? `⚠ 票券 #${item.tokenId} 重複入場（其他入口已核銷）` : `票券 #${item.tokenId} 補送被拒（${name}）`;
        setLog((l) => [{ ok: false, why, ms: 0, at: now() }, ...l].slice(0, 20));
        if (name !== "TicketUsed") addAlert(`票券 #${item.tokenId} 已放行，但補送被拒（${explainError(e, contract.interface)}），鏈上仍是未使用`);
      }
    }
    savePending(left);
    if (!left.length) setRetryReason(null);
    else checkGas();
    setSyncing(false);
    flushing.current = false;
  }, [offline, contract, signer, savePending, checkGas]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (offline || !pending.length) return;
    flush();
    const t = setInterval(flush, 15000);
    return () => clearInterval(t);
  }, [offline, pending.length, flush]);

  // 連線時把待補送清單（只有票號與掃描時間）備份到伺服器，主辦方看得到哪些入口有離線紀錄
  useEffect(() => {
    if (offline || !eventId || !signer) return;
    syncGateSession(signer, eventId, deviceId(), pending.map((x) => ({ tokenId: x.tokenId, scannedAt: x.scannedAt }))).catch(() => {});
  }, [pending.length, offline, eventId, signer]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data.length) return ownCard || (demo ? (
    <>
      <div className="notice warn">這個錢包還沒有可以驗票的活動。照下面的步驟自己建一場就能體驗。</div>
      <DemoGateGuide />
    </>
  ) : (
    <div className="notice warn">
      這個錢包沒有被任何活動授權驗票，也沒有用這個錢包建立的活動。
      驗票人員只能驗「授權給他的活動」：主辦方可以在這一頁按「授權自己驗票」，或在活動管理頁新增驗票人員的錢包地址。
    </div>
  ));

  return (
    <>
      {gasLow && (
        <div className="notice bad">
          <b>這個驗票錢包沒有 MEC，核銷寫不上鏈。</b>
          畫面會顯示「通過」，但鏈上這張票仍是未使用，持票人還能轉讓或退票。
          請先轉入少量 MEC 到 <code style={{ wordBreak: "break-all" }}>{address}</code>（0.1 MEC 就能核銷很多張）。
        </div>
      )}
      {!offline && pending.length > 0 && (
        <div className="notice bad">
          <b>{pending.length} 張票已放行，但還沒寫上鏈</b>（{pending.map((p) => `#${p.tokenId}`).join("、")}）。
          {retryReason && <>{retryReason}。</>}每 15 秒自動重試；寫上鏈之前，這些票仍可被轉讓或退票。
        </div>
      )}
      {alerts.map((a) => (
        <div key={a} className="notice bad row between" style={{ gap: 8 }}>
          <span>{a}</span>
          <button className="btn small ghost" onClick={() => setAlerts((x) => x.filter((y) => y !== a))}>知道了</button>
        </div>
      ))}
      {result && (
        <div role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setResult(null); busy.current = false; } }} className={`gate-result ${result.ok ? "pass" : "fail"}`} onClick={() => { setResult(null); busy.current = false; }}>
          <div>
            <Mascot mood={result.ok ? "jump" : "sad"} className="gate-mascot" />
            <div className="big">{result.ok ? "通過" : "不通過"}</div>
            <div className="why">{result.why}</div>
            <div style={{ opacity: 0.8, marginTop: 12 }}>{result.ms} 毫秒</div>
          </div>
        </div>
      )}

      <div className="card">
        <div className="field">
          <label>驗票活動</label>
          <select value={eventId || ""} onChange={(e) => setEventId(Number(e.target.value))}>
            {data.map((e) => <option key={e.id} value={e.id}>{e.title || `活動 #${e.id}`}</option>)}
          </select>
        </div>
        <div className="gate-board">
          <div>
            <span className="gate-count"><CountUp value={count ?? 0} /></span>
            <span className="gate-count-k">今日已核銷（張）{pending.length > 0 && <>，待補送 <b>{pending.length}</b> 張</>}</span>
          </div>
          <span className={`gate-connection ${offline ? "bad" : "ok"}`}>● {offline ? "離線" : "線上"}</span>
        </div>
        <div className="row between small" style={{ marginTop: 8 }}>
          <span className="muted">離線名單：{snapshot ? `${Object.keys(snapshot.tickets).length} 張，${new Date(snapshot.at).toLocaleTimeString("zh-TW", { hour12: false })} 更新` : "尚未下載"}</span>
          <label className="check" style={{ margin: 0 }}>
            <input type="checkbox" checked={forceOffline} onChange={(e) => setForceOffline(e.target.checked)} />模擬離線
          </label>
        </div>
        <div className="row between small" style={{ marginTop: 8 }}>
          <span>
            本機是第{" "}
            <select aria-label="入口編號" style={LANE_SELECT} value={lanes.lane} onChange={(e) => saveLanes(e.target.value, lanes.lanes)}>
              {Array.from({ length: lanes.lanes }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
            </select>{" "}
            號入口，共{" "}
            <select aria-label="入口總數" style={LANE_SELECT} value={lanes.lanes} onChange={(e) => saveLanes(lanes.lane, e.target.value)}>
              {Array.from({ length: 20 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
            </select>{" "}
            個
          </span>
        </div>
        <div className="muted small" style={{ marginTop: 4 }}>
          {lanes.lanes <= 1
            ? "只有一個入口：離線時所有票都可以從這裡進場。"
            : `離線時本入口只放行${lanes.lanes === 2 ? (lanes.lane === 1 ? "單號" : "雙號") : `票號除以 ${lanes.lanes} 餘 ${lanes.lane % lanes.lanes} 的`}票（陪同票不限），避免同一張票從兩個入口各進一次。連線時不受限制。`}
        </div>
        {!offline && pending.length > 0 && (
          <button className="btn ghost small block" style={{ marginTop: 8 }} disabled={syncing} onClick={flush}>
            {syncing ? "補送中…" : `立即補送 ${pending.length} 張`}
          </button>
        )}
      </div>

      <Scanner active={camera} onScan={verify} />
      <button className="btn block" onClick={() => setCamera((c) => !c)}>{camera ? "關閉相機" : "開啟相機掃描"}</button>

      <div className="card" style={{ marginTop: 14 }}>
        <label htmlFor="manual">或貼上入場碼文字</label>
        <textarea id="manual" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="FT1.… 或 FT2.…" style={{ minHeight: 70 }} />
        <button className="btn ghost block" style={{ marginTop: 8 }} disabled={!manual.trim()} onClick={() => { verify(manual); setManual(""); }}>驗證</button>
      </div>

      {log.length > 0 && (
        <div className="card">
          <h2>最近紀錄</h2>
          <ul className="list small">
            {log.map((r, i) => (
              <li key={i} className="row between">
                <span className="meta-row"><span>{r.at}</span><b className={r.ok ? "ok-t" : "bad-t"}>{r.ok ? "通過" : "不通過"}</b><span>{r.why}</span></span>
                <span className="muted meta-row">
                  <span>{r.ms}ms</span>{r.ok && <span>{r.chain === "done" ? "已核銷" : r.chain === "dup" ? "鏈上顯示重複" : r.chain === "failed" ? "核銷失敗" : r.chain === "queued" ? "待補送" : "核銷中"}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {ownCard}
    </>
  );
}

/** 核銷交易沒送出去的原因（白話）：會重試的情況才用這個 */
function chainFailReason(e, iface) {
  if (e?.code === "ACTION_REJECTED" || e?.code === 4001) return "你在錢包按了拒絕：請在錢包按確認，否則這張票沒有真正核銷";
  if (e?.code === "INSUFFICIENT_FUNDS" || /insufficient funds/i.test(e?.message || "")) return "驗票錢包的 MEC 不夠付手續費，請先轉入少量 MEC";
  return explainError(e, iface);
}

// 入口設定的下拉選單要嵌在句子裡（全域樣式是整行寬）
const LANE_SELECT = { width: "auto", display: "inline-block", minHeight: 36, padding: "4px 8px" };

function Scanner({ active, onScan }) {
  const ref = useRef(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    if (!active) return;
    const qr = new Html5Qrcode("ft-scanner");
    ref.current = qr;
    qr.start({ facingMode: "environment" }, { fps: 10, qrbox: { width: 240, height: 240 } }, (text) => onScan(text), () => {})
      .catch(() => setErr("無法開啟相機，請確認已允許相機權限（需 HTTPS 或 localhost）"));
    return () => {
      qr.isScanning ? qr.stop().then(() => qr.clear()).catch(() => {}) : qr.clear();
    };
  }, [active, onScan]);
  if (!active) return null;
  return (
    <div className="card">
      <div id="ft-scanner" style={{ width: "100%" }} />
      {err && <div className="notice bad">{err}</div>}
    </div>
  );
}

// 驗票手機的本機儲存（localStorage）：依部署、活動區分。
// 用部署代號（含部署區塊）而不是只用合約地址：本機鏈每次重開，合約地址都一樣，
// 只用地址的話，手機會拿上一次 demo 的「已放行」紀錄判斷這次的票（2026-11-28 實測：沒用過的票顯示已使用）。
function gateStore(cfg, eventId) {
  const prefix = `fairticket.gate.${cfg.deploymentId || `${cfg.chainId}.${cfg.contract}`}.${eventId}.`.toLowerCase();
  return {
    get(k) {
      try {
        return JSON.parse(localStorage.getItem(prefix + k) || "null");
      } catch {
        return null;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(prefix + k, JSON.stringify(v));
      } catch {
        /* 無痕模式：只存在記憶體 */
      }
    },
  };
}

// 這支驗票手機的代號（備份待補送清單用，不含個資）
function deviceId() {
  try {
    let id = localStorage.getItem("fairticket.gate.device");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("fairticket.gate.device", id);
    }
    return id;
  } catch {
    return "unknown";
  }
}
