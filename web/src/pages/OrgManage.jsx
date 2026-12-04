import { isId } from "../lib/ids";
// O3 活動管理：統計、結束登記、上傳種子開獎、分批排序、驗票人員、取消活動（LT-3～LT-6、EV-3、EV-5、AD-3）
// 分批搶購：各票區銷售、待配位訂單、手動結算
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { HDNodeWallet, isAddress, keccak256 } from "ethers";
import { useApp, useLoad, useNow } from "../lib/app";
import { devMine, devTimeTravel, getEventMeta, putEventMeta } from "../lib/api";
import { zoneMeta } from "./OrgCreate";
import { OrganizerAppeals } from "../components/Transparency";
import { REFUND_REASONS } from "../lib/config";
import { fmtCountdown, fmtTime, loadEvent, loadQueue, loadTickets, mec, priceRange, queryLogs, short, zoneInfo } from "../lib/chain";
import { TxButton, ErrorBox, Loading, ModeBadge, NeedAccount, StatusBadge } from "../components/ui";
import { MoneyFlow } from "../components/Motion";
import { posterSrc } from "../data/photos";
import { GalleryEditor, ImagePicker, SectionsEditor, badImageUrl, resolveMedia } from "../components/MediaFields";
import { CATEGORIES } from "../lib/categories";
import { CountUp } from "../lib/motion";
import { countLotteryWaiting } from "../lib/organizerStats";

const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";

export default function OrgManage() {
  return (
    <div className="page wide">
      <NeedAccount text="請先在右上角選擇主辦方帳號">
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { id } = useParams();
  const { contract, provider, address, send, notify, isLocal, syncTime, refresh, cfg } = useApp();
  const now = useNow();
  const [gateInput, setGateInput] = useState("");
  const [drawing, setDrawing] = useState(false);
  const seedInput = useRef(null);
  const revealLock = useRef(false);
  const [revealing, setRevealing] = useState(false);

  const { data, error, loading } = useLoad(async () => {
    if (!isId(id)) return null;
    const ev = await loadEvent(contract, id);
    if (!ev) return null;
    const [meta, queue, tickets, block, gateLogs, released, transferred, checked, escrow, revenue] = await Promise.all([
      getEventMeta(id), loadQueue(contract, id, 0), loadTickets(contract), provider.getBlockNumber(),
      queryLogs(contract, contract.filters.GateUpdated(id), cfg.deployBlock),
      queryLogs(contract, contract.filters.TicketReleased(id), cfg.deployBlock),
      queryLogs(contract, contract.filters.TicketTransferred(id), cfg.deployBlock),
      queryLogs(contract, contract.filters.CheckedIn(id), cfg.deployBlock),
      contract.escrow(id), contract.revenue(id),
    ]);
    const gates = new Map();
    for (const l of gateLogs) gates.set(l.args.gate, l.args.allowed);
    const evTickets = tickets.filter((t) => t.eventId === ev.id);
    const sold = evTickets.filter((t) => !t.inPool).length;
    const waiting = countLotteryWaiting(ev, queue);
    // C-4：中籤但還沒領票的名額（活動開始後任何人可代領，票仍發給中籤者）
    const unclaimed = ev.mode === "lottery" ? queue.filter((e) => e.assigned !== 255 && !e.withdrawn && !e.settled).map((e) => e.position) : [];
    let batch = null;
    if (ev.mode === "batch") {
      // 各票區：已售、候補；訂單：待配位／成交／退款
      const [orders, queues] = await Promise.all([
        contract.getOrders(id, 0, 5000),
        Promise.all(ev.zones.map((z) => loadQueue(contract, id, z.index))),
      ]);
      const st = orders.map((o) => Number(o.state));
      batch = {
        pending: st.filter((x) => x === 0).length, filled: st.filter((x) => x === 1).length, refunded: st.filter((x) => x === 2).length,
        waitlists: queues.map((q) => q.filter((e, i) => i >= q.head && !e.withdrawn && !e.settled).length),
      };
    }
    return {
      ev, meta, block, escrow, revenue, batch, unclaimed,
      gates: [...gates].filter(([, on]) => on).map(([g]) => g),
      stats: {
        entrants: ev.entrants,
        winners: ev.winners,
        waiting, sold,
        transfers: released.length + transferred.length,
        checkins: checked.length,
      },
    };
  }, [id]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="notice">找不到此活動</div>;
  const { ev, meta, block, gates, stats, escrow, revenue, batch, unclaimed } = data;
  if (ev.organizer.toLowerCase() !== address.toLowerCase())
    return <div className="notice bad">只有這場活動的主辦方（{short(ev.organizer)}）可以管理。請切換帳號。</div>;

  const revealExpired = now > ev.revealDeadline || (ev.drawBlock && block > ev.drawBlock + 256);
  const checkinRate = stats.sold ? Math.round((stats.checkins / stats.sold) * 100) : 0;

  async function reveal(file) {
    if (revealLock.current) return;
    revealLock.current = true;
    setRevealing(true);
    try {
      const doc = JSON.parse(await file.text());
      if (!doc.seed || keccak256(doc.seed) !== ev.seedCommit) return notify("error", "這個種子檔不屬於這場活動（與建立時的承諾不符）", 6000);
      const rc = await send((c) => c.revealSeed(ev.id, doc.seed), { pending: "公開種子中…", success: "種子已公開，開始排序" });
      if (rc) await drawAll(); // 公開種子後直接接著排序，主辦方不用再按一次
    } catch {
      notify("error", "無法讀取種子檔，請確認檔案正確");
    } finally { revealLock.current = false; setRevealing(false); }
  }

  async function drawAll() {
    setDrawing(true);
    try {
      for (let i = 0; i < 100; i++) {
        const s = Number(await contract.statusOf(ev.id));
        if (s !== 3) break;
        const rc = await send((c) => c.draw(ev.id, 50), { pending: `排序中（第 ${i + 1} 批）…`, success: "排序完成" });
        if (!rc) break;
      }
    } finally { setDrawing(false); }
  }

  async function travel(seconds) {
    await devTimeTravel(seconds);
    await syncTime();
    refresh();
  }

  // C-4：逐筆代領；某一筆失敗（例如中籤者已達每人上限）不影響其他筆
  async function claimAll() {
    for (const position of unclaimed) {
      await send((c) => c.claim(ev.id, position), { pending: "代為領票中…", success: "已代為領票" });
      await new Promise((r) => setTimeout(r, 300)); // 連線對同一個查詢有 250ms 快取：本機鏈出塊太快，馬上送下一筆會拿到舊的交易序號
    }
  }

  async function addGate(addr) {
    if (!isAddress(addr)) return notify("error", "請輸入正確的錢包地址");
    await send((c) => c.setGate(ev.id, addr, true), { success: "已新增驗票人員" });
    setGateInput("");
  }

  const demoGate = isLocal ? HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, "m/44'/60'/0'/0/2").address : null;

  return (
    <>
      <header className="org-head" style={posterSrc(meta?.poster_url) ? { "--org-poster": `url("${posterSrc(meta.poster_url)}")` } : undefined}>
        <div className="org-head-main">
          <div className="row" style={{ gap: 6 }}><ModeBadge ev={ev} /><StatusBadge ev={ev} /></div>
          <h1>{meta?.title || `活動 #${ev.id}`}</h1>
          <p className="small meta-row">
            <span>活動 #{ev.id}</span><span>{priceRange(ev)}</span><span>{ev.supply} 張</span><span>每人限購 {ev.maxPerPerson}</span>
            <span>轉讓 {ev.transferLimit} 次</span><span>抽成 {ev.royaltyBps / 100}%</span>
            {ev.onePerHolder && <span>一人一張入場</span>}{ev.mode === "batch" && <span>每 {ev.batchSecs} 秒一批</span>}
          </p>
        </div>
        <div className="row org-head-links">
          <Link className="btn small press" to={`/org/${ev.id}/risk`}>AI 風險儀表板</Link>
          <Link className="btn small ghost on-photo press" to={`/verify/${ev.id}`}>公開驗證頁</Link>
          <Link className="btn small ghost on-photo press" to={`/e/${ev.id}`}>粉絲看到的頁面</Link>
        </div>
      </header>

      <EventTimeline ev={ev} now={now} revenue={revenue} sold={stats.sold} />
      <NextStep ev={ev} now={now} block={block} revealExpired={revealExpired} revenue={revenue} unclaimed={unclaimed} gates={gates} pending={batch?.pending || 0} sold={stats.sold} />

      <nav className="event-tabs org-tabs" aria-label="管理項目">
        <a href="#org-live">即時售票</a><a href="#org-flow">{ev.mode === "batch" ? "銷售與配位" : "抽選流程"}</a>
        <a href="#org-gates">驗票人員</a><a href="#org-money">款項</a><a href="#org-meta">活動資訊</a>
      </nav>

      <OrgLive id={ev.id} />

      <MetaEditor ev={ev} meta={meta} />

      {ev.mode === "batch" ? <BatchPanel ev={ev} meta={meta} batch={batch} stats={stats} escrow={escrow} checkinRate={checkinRate} now={now} /> : (
        <>
      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="k">登記數</div><div className="v">{stats.entrants}</div></div>
        <div className="stat"><div className="k">中籤數</div><div className="v">{stats.winners}</div></div>
        <div className="stat"><div className="k">候補中</div><div className="v">{stats.waiting}</div></div>
        <div className="stat"><div className="k">轉讓數</div><div className="v">{stats.transfers}</div></div>
        <div className="stat"><div className="k">核銷率</div><div className="v">{checkinRate}%</div></div>
        <div className="stat"><div className="k">代管金額</div><div className="v" style={{ fontSize: "1rem" }}>{mec(escrow)}</div></div>
      </div>

      <div className="card" id="org-flow">
        <h2>抽選流程</h2>
        <ol className="list small">
          <li>登記：{fmtTime(ev.regStart)} 到 {fmtTime(ev.regEnd)} {ev.status === "Registering" && (ev.regEnd > now ? <span className="badge brand">{fmtCountdown(ev.regEnd - now)} 後截止</span> : <span className="badge warn">已截止，可以結束登記</span>)}</li>
          <li>結束登記：截止後任何人都可以按，合約會指定 5 個區塊後的區塊作為開獎區塊</li>
          <li>上傳種子開獎：期限 {fmtTime(ev.revealDeadline)}，逾期活動自動取消、全額退款</li>
          <li>分批排序：處理完所有登記者後，前 {ev.supply} 名中籤，其餘依序候補</li>
        </ol>
        {(ev.status === "Registering" || ev.status === "Created") && (
          <TxButton className="btn block" disabled={now < ev.regEnd} onClick={() => send((c) => c.closeRegistration(ev.id), { success: "登記已結束" })}>
            {now < ev.regEnd ? `結束登記（${fmtCountdown(ev.regEnd - now)} 後可按）` : "結束登記"}
          </TxButton>
        )}
        {ev.status === "Closed" && !revealExpired && (
          <div className="stack">
            <p className="small">開獎區塊 #{ev.drawBlock}，目前區塊 #{block}。{block <= ev.drawBlock ? `還要等 ${ev.drawBlock - block + 1} 個區塊。` : "可以上傳種子了。"}</p>
            <button type="button" className="btn block" disabled={block <= ev.drawBlock || revealing || drawing} onClick={() => seedInput.current?.click()}>
              {revealing || drawing ? "開獎中…" : "上傳種子檔並開獎"}
            </button>
            <input ref={seedInput} type="file" accept="application/json" hidden disabled={block <= ev.drawBlock || revealing || drawing}
              onChange={(e) => { const file = e.target.files[0]; e.target.value = ""; if (file) void reveal(file); }} />
          </div>
        )}
        {ev.status === "Closed" && revealExpired && (
          <TxButton className="btn danger block" onClick={() => send((c) => c.cancelIfNotRevealed(ev.id), { success: "活動已取消，登記者可全額退款" })}>已逾期未開獎：取消活動並開放退款</TxButton>
        )}
        {ev.status === "Drawing" && (
          <TxButton className="btn block" disabled={drawing} onClick={drawAll}>{drawing ? "排序中…" : `執行排序（已處理 ${ev.drawCursor}/${stats.entrants}）`}</TxButton>
        )}
        {ev.status === "Drawn" && <div className="notice ok">抽選完成。<Link to={`/verify/${ev.id}`}>到公開驗證頁重算結果</Link></div>}
      </div>

        </>
      )}

      <div className="card" id="org-gates">
        <h2>驗票人員</h2>
        <ul className="list small">
          {gates.length === 0 && <li className="muted">尚未指定</li>}
          {gates.map((g) => (
            <li key={g} className="row between">
              <code>{g}</code>
              <TxButton className="btn small ghost" onClick={() => send((c) => c.setGate(ev.id, g, false), { success: "已移除" })}>移除</TxButton>
            </li>
          ))}
        </ul>
        <div className="row" style={{ marginTop: 8 }}>
          <input style={{ flex: 1, minWidth: 0 }} value={gateInput} onChange={(e) => setGateInput(e.target.value.trim())} placeholder="驗票錢包地址 0x…" />
          <TxButton className="btn small" onClick={() => addGate(gateInput)}>新增</TxButton>
        </div>
        {address && !gates.some((g) => g.toLowerCase() === address.toLowerCase()) && <TxButton className="btn small ghost" style={{ marginTop: 8, marginRight: 8 }} onClick={() => addGate(address)}>把我自己加為驗票人員</TxButton>}
        {demoGate && !gates.includes(demoGate) && <TxButton className="btn small ghost" style={{ marginTop: 8 }} onClick={() => addGate(demoGate)}>加入 demo 驗票帳號</TxButton>}
      </div>

      {ev.status === "Drawn" && now < ev.startTime && <RefundWindowCard ev={ev} now={now} />}

      <OrganizerAppeals eventId={ev.id} />

      <div className="card" id="org-money">
        <h2>款項</h2>
        <p className="small">已售票款 {mec(revenue)}，活動開始（{fmtTime(ev.startTime)}）後才能結算，確保取消時所有人都能全額退款。</p>
        {ev.status === "Drawn" && now >= ev.startTime && unclaimed.length > 0 && (
          <div className="notice" style={{ marginBottom: 10 }}>
            <p className="small" style={{ marginTop: 0 }}>還有 <b>{unclaimed.length}</b> 位中籤者未領票。活動開始後視為成交：代為領票後，票會發到中籤者的錢包，票款才會算進可結算的金額。</p>
            <TxButton className="btn small" onClick={claimAll}>代為領票（{unclaimed.length} 筆）</TxButton>
          </div>
        )}
        <TxButton className="btn ghost block" disabled={ev.status !== "Drawn" || now < ev.startTime || revenue === 0n}
          onClick={() => send((c) => c.settleRevenue(ev.id), { success: "票款已記入你的錢包，可到「錢包」提領" })}>結算票款 {mec(revenue)}</TxButton>
      </div>

      {ev.status !== "Cancelled" && now < ev.startTime && (
        <div className="card">
          <h2>取消活動</h2>
          <p className="small">取消後所有已付款者都能領回全額，無法復原。</p>
          <TxButton className="btn danger block" onClick={() => window.confirm("確定取消活動？所有人都會全額退款，且無法復原。") && send((c) => c.cancelEvent(ev.id), { success: "活動已取消" })}>取消活動</TxButton>
        </div>
      )}

      {isLocal && (
        <div className="card flat">
          <h3>本機 demo 工具</h3>
          <p className="hint">只在本機鏈出現：快轉鏈上時間或出塊，用來在 demo 中跳過等待。</p>
          <div className="row">
            <button className="btn small ghost" onClick={() => travel(3600)}>快轉 1 小時</button>
            <button className="btn small ghost" onClick={() => travel(86400)}>快轉 1 天</button>
            {ev.mode === "batch" && ev.regStart > now && <button className="btn small ghost" onClick={() => travel(ev.regStart - now)}>快轉到開賣</button>}
            {ev.mode === "lottery" && ev.regStart > now && <button className="btn small ghost" onClick={() => travel(ev.regStart - now + 2)}>快轉到開放登記</button>}
            {ev.mode === "lottery" && ev.regEnd > now && <button className="btn small ghost" onClick={() => travel(ev.regEnd - now + 5)}>快轉到登記截止</button>}
            <button className="btn small ghost" onClick={async () => { await devMine(6); refresh(); }}>出 6 個區塊</button>
          </div>
          {ev.mode === "lottery" && <p className="hint">本機種子活動的種子檔在 <code>deployments/seed-event-{ev.id}.localhost.json</code>（{cfg.network}）。</p>}
        </div>
      )}
    </>
  );
}

function BatchPanel({ ev, meta, batch, stats, escrow, checkinRate, now }) {
  const { send } = useApp();
  const pct = (z) => Math.round((z.issued / z.supply) * 100);
  return (
    <>
      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="k">已售</div><div className="v">{ev.sold}/{ev.supply}</div></div>
        <div className="stat"><div className="k">訂單</div><div className="v">{batch.filled + batch.refunded + batch.pending}</div></div>
        <div className="stat"><div className="k">沒搶到退款</div><div className="v">{batch.refunded}</div></div>
        <div className="stat"><div className="k">轉讓數</div><div className="v">{stats.transfers}</div></div>
        <div className="stat"><div className="k">核銷率</div><div className="v">{checkinRate}%</div></div>
        <div className="stat"><div className="k">代管金額</div><div className="v" style={{ fontSize: "1rem" }}>{mec(escrow)}</div></div>
      </div>

      <div className="card" id="org-flow">
        <h2>各票區銷售</h2>
        <ul className="list">
          {ev.zones.map((z) => {
            const info = zoneInfo(meta, ev, z.index);
            return (
              <li key={z.index}>
                <div className="row between">
                  <span><span className="zone-swatch inline" style={{ background: info.color }} aria-hidden /> {info.name} · {mec(z.price)}{z.accessible && <span className="badge ok" style={{ marginLeft: 6 }}>無障礙</span>}</span>
                  <span className="small">{z.issued}/{z.supply} 張{batch.waitlists[z.index] > 0 && ` · 候補 ${batch.waitlists[z.index]} 人`}</span>
                </div>
                <div className="meter" role="img" aria-label={`已售 ${pct(z)}%`}><span style={{ width: `${pct(z)}%`, background: info.color }} /></div>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="card">
        <h2>分批搶購</h2>
        <ol className="list small">
          <li>開賣：{fmtTime(ev.regStart)} {now < ev.regStart && <span className="badge">{fmtCountdown(ev.regStart - now)} 後</span>}</li>
          <li>停售：{fmtTime(ev.regEnd)}</li>
          <li>每 {ev.batchSecs} 秒一批：一批結束後，身分驗證服務會自動結算（錨定區塊 → 用區塊亂數洗牌 → 依序配位，張數不夠的訂單全額退款）</li>
        </ol>
        {batch.pending > 0 ? (
          <div className="stack">
            <p className="small">還有 <b>{batch.pending}</b> 筆訂單等待配位。自動結算沒反應時，可以手動處理（任何人都能按，結果一樣由鏈上亂數決定）。</p>
            <TxButton className="btn ghost block" onClick={() => send((c) => c.settleBatch(ev.id, 40), { pending: "結算中…", success: "已處理一步，還有剩的話請再按一次" })}>手動結算下一步</TxButton>
          </div>
        ) : (
          <div className="notice ok">目前沒有待配位的訂單。<Link to={`/verify/${ev.id}`}>到公開驗證頁重算每一批</Link></div>
        )}
      </div>
    </>
  );
}

/**
 * 編輯活動資訊（鏈下）：名稱、介紹、地點、海報、購票須知、票區名稱與顏色。
 * 票價、張數、時間與規則在合約裡，這裡改不了。以主辦方錢包簽章送到身分驗證服務。
 */
function MetaEditor({ ev, meta }) {
  const { signer, notify, refresh } = useApp();
  const init = () => ({
    title: meta?.title || "", description: meta?.description || "", venue: meta?.venue || "",
    organizer_name: meta?.organizer_name || "", notice: meta?.notice || "", category: meta?.category || "",
    poster: meta?.poster_url || "", seatmap: meta?.seatmap_url || "", gallery: [...(meta?.gallery || [])],
    sections: (meta?.sections || []).map((s) => ({ title: s.title, text: s.text || "", images: [...(s.images || [])] })),
    zones: ev.zones.map((z) => zoneInfo(meta, ev, z.index)).map((z) => ({ name: z.name, color: z.color, obstructed: z.obstructed, note: z.note, tier: z.tier, areas: z.areas })),
  });
  const setVal = (k) => (v) => setF((s) => ({ ...s, [k]: v }));
  const [f, setF] = useState(init);
  const [open, setOpen] = useState(!meta?.title); // 還沒有活動資訊（例如建立時儲存失敗）就直接展開
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const setZoneVal = (i, k, v) => setF((s) => ({ ...s, zones: s.zones.map((z, j) => (j === i ? { ...z, [k]: v } : z)) }));
  const setZone = (i, k) => (e) => setZoneVal(i, k, e.target.value);

  async function save(e) {
    e.preventDefault();
    if (!f.title.trim()) return notify("error", "請填寫活動名稱");
    if (badImageUrl(f.poster) || badImageUrl(f.seatmap)) return notify("error", "圖片網址必須是 https:// 開頭");
    if (f.zones.some((z) => !z.name.trim())) return notify("error", "請填寫每個票區的名稱");
    if (f.zones.some((z) => z.obstructed && !(z.note || "").trim())) return notify("error", "視線受限的票區請說明哪裡被擋");
    setBusy(true);
    try {
      // 新選的圖片先上傳（每張一次錢包簽章），拿到網址後再存活動資訊
      const media = await resolveMedia(signer, ev.id, f);
      await putEventMeta(signer, ev.id, {
        title: f.title.trim(), description: f.description, venue: f.venue, organizer_name: f.organizer_name,
        notice: f.notice, category: f.category, ...media,
        zones: f.zones.map(zoneMeta),
      });
      notify("success", "活動資訊已更新");
      setOpen(false);
      refresh();
    } catch (err) {
      notify("error", err.message || "儲存失敗，請稍後再試");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="card flat row between" id="org-meta">
        <span className="small">活動名稱、分類、介紹、海報、座位圖、相簿、分段介紹、購票須知、票區名稱與視線說明可以隨時修改。</span>
        <button className="btn small ghost" onClick={() => { setF(init()); setOpen(true); }}>編輯活動資訊</button>
      </div>
    );
  }
  return (
    <form className="card" id="org-meta" onSubmit={save}>
      <h2>編輯活動資訊</h2>
      {!meta?.title && <div className="notice warn" style={{ marginBottom: 12 }}>這場活動還沒有活動資訊（可能是建立時儲存失敗），請補上。</div>}
      <div className="grid2 grid-title">
        <div className="field"><label>活動名稱</label><input value={f.title} onChange={set("title")} maxLength={80} required /></div>
        <div className="field"><label htmlFor="ev-category">分類</label>
          <select id="ev-category" value={f.category} onChange={set("category")}>
            <option value="">未分類</option>
            {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
        </div>
      </div>
      <div className="field"><label>介紹</label><textarea value={f.description} onChange={set("description")} maxLength={2000} /></div>
      <div className="grid2">
        <div className="field"><label>地點</label><input value={f.venue} onChange={set("venue")} maxLength={120} /></div>
        <div className="field"><label>主辦單位</label><input value={f.organizer_name} onChange={set("organizer_name")} maxLength={60} /></div>
      </div>
      <div className="grid2">
        <ImagePicker label="海報" value={f.poster} onChange={setVal("poster")} notify={notify} hint="首頁卡片、票券主圖、活動頁橫幅都會用這張。建議橫式 16:9。" />
        <ImagePicker label="座位圖" value={f.seatmap} onChange={setVal("seatmap")} notify={notify} hint="場地的實際座位配置，活動頁會放在「請選擇區域」清單旁邊。沒有的話，會依票價自動畫示意圖。" />
      </div>
      <GalleryEditor value={f.gallery} onChange={setVal("gallery")} notify={notify} />
      <SectionsEditor value={f.sections} onChange={setVal("sections")} notify={notify} />
      <div className="field"><label>購票須知（選填）</label><textarea value={f.notice} onChange={set("notice")} maxLength={2000} /></div>
      {(
        <div className="field">
          <label>票區名稱與顏色</label>
          <div className="zone-editor">
            {f.zones.map((z, i) => (
              <div className="zone-edit" key={i}>
                <div className="zone-meta-row">
                  <input type="color" aria-label={`票區 ${i + 1} 顏色`} value={z.color} onChange={setZone(i, "color")} />
                  <input aria-label={`票區 ${i + 1} 名稱`} value={z.name} onChange={setZone(i, "name")} maxLength={20} />
                  <span className="small muted">{mec(ev.zones[i].price)} · {ev.zones[i].supply} 張</span>
                </div>
                <label className="check zone-obs">
                  <input type="checkbox" checked={!!z.obstructed} onChange={(e) => setZoneVal(i, "obstructed", e.target.checked)} />
                  <span>視線部分受限</span>
                </label>
                {z.obstructed && (
                  <input className="zone-obs-note" aria-label={`票區 ${i + 1} 視線受限說明`} value={z.note || ""} onChange={(e) => setZoneVal(i, "note", e.target.value)} maxLength={80} placeholder="說明哪裡被擋，例如：後排被音控台遮擋，看不到舞台右側" />
                )}
              </div>
            ))}
          </div>
          <div className="hint">票價與張數寫在合約裡，不能修改。舞台或場地變動造成新的視線遮蔽時，請在這裡更新並考慮開放退票。</div>
        </div>
      )}
      <div className="row">
        <button className="btn" disabled={busy}>{busy ? "儲存中…" : "儲存（需要錢包簽章）"}</button>
        {meta?.title && <button type="button" className="btn ghost" onClick={() => setOpen(false)}>取消</button>}
      </div>
    </form>
  );
}

/** 開放退票期：活動重大變更時建議免手續費。開放後只能延長、只能降低手續費 */
function RefundWindowCard({ ev, now }) {
  const { send, notify } = useApp();
  const open = ev.refundUntil > now;
  const toInput = (unix) => {
    const d = new Date(unix * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const [until, setUntil] = useState(toInput(open ? ev.refundUntil : Math.min(now + 7 * 86400, ev.startTime - 3600)));
  const [fee, setFee] = useState(open ? String(ev.refundFeeBps / 100) : "0");
  const [reason, setReason] = useState(2);

  function submit() {
    const u = Math.floor(new Date(until).getTime() / 1000);
    const bps = Math.round(Number(fee) * 100);
    if (!(u > now) || u > ev.startTime) return notify("error", "退票截止要在現在之後、活動開始之前");
    if (!(bps >= 0 && bps <= 1000)) return notify("error", "手續費請填 0–10%");
    if (open && (u < ev.refundUntil || bps > ev.refundFeeBps)) return notify("error", "已開放的退票期只能延長、手續費只能調低");
    return send((c) => c.openRefundWindow(ev.id, u, bps, reason), { pending: "開放退票中…", success: "已開放退票，持票人會在活動頁看到公告" });
  }

  return (
    <div className="card">
      <h2>退票</h2>
      {open ? (
        <div className="notice warn" style={{ marginBottom: 10 }}>退票開放中：到 {fmtTime(ev.refundUntil)}，手續費 {ev.refundFeeBps / 100}%。只能延長或降低手續費。</div>
      ) : (
        <p className="small">換場地、改時間、取消部分演出、舞台變動造成視線遮蔽時，建議開放免手續費的退票期。退款由合約代管的票款直接退給持票人，退出的票以原價配給候補的人。</p>
      )}
      <div className="grid2">
        <div className="field"><label>退票截止</label><input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} /></div>
        <div className="field"><label>手續費（%，上限 10）</label><input type="number" min="0" max="10" step="0.5" value={fee} onChange={(e) => setFee(e.target.value)} /></div>
      </div>
      <div className="field">
        <label>原因（公開在透明度報告）</label>
        <select value={reason} onChange={(e) => setReason(Number(e.target.value))}>
          {REFUND_REASONS.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
        </select>
      </div>
      <TxButton className="btn ghost block" onClick={submit}>{open ? "更新退票期" : "開放退票"}</TxButton>
    </div>
  );
}

/**
 * 即時售票數字與資金流：每 5 秒直接讀合約（不重新載入整頁，避免打斷正在編輯的表單）。
 * 付款筆數變多 → 光點從粉絲流進合約；代管金額變少（結算給主辦方）→ 光點從合約流向主辦方。
 */
function OrgLive({ id }) {
  const { contract } = useApp();
  const [s, setS] = useState(null);
  const [pulses, setPulses] = useState([]);
  const prev = useRef(null);
  const seq = useRef(0);
  useEffect(() => {
    let alive = true;
    async function poll() {
      if (document.hidden) return;
      try {
        const [ev, escrow] = await Promise.all([loadEvent(contract, id), contract.escrow(id)]);
        if (!alive || !ev) return;
        const next = { paid: ev.mode === "batch" ? Number(ev.orders) : Number(ev.entrants), sold: Number(ev.sold || 0), supply: Number(ev.supply), escrow, batch: ev.mode === "batch" };
        const p = prev.current;
        if (p) {
          const add = [];
          for (let i = 0; i < Math.min(12, next.paid - p.paid); i++) add.push({ id: ++seq.current, kind: "in" });
          if (next.escrow < p.escrow) add.push({ id: ++seq.current, kind: "out" });
          if (add.length) setPulses((x) => [...x, ...add].slice(-40));
        }
        prev.current = next;
        setS(next);
      } catch {
        /* 下一輪再試 */
      }
    }
    poll();
    const t = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [contract, id]);
  if (!s) return null;
  return (
    <section className="org-live" id="org-live" aria-label="即時售票">
      <dl className="live-nums">
        <div><dt>{s.batch ? "訂單" : "登記"}</dt><dd><CountUp value={s.paid} /></dd></div>
        {s.batch && <div><dt>已售</dt><dd><CountUp value={s.sold} />／{s.supply}</dd></div>}
        <div><dt>代管金額</dt><dd className="small-v">{mec(s.escrow)}</dd></div>
      </dl>
      <MoneyFlow pulses={pulses} labels={{ contract: "代管", org: "活動後結算" }} />
    </section>
  );
}

/**
 * 活動進度軸：依鏈上狀態標出這場活動走到哪一步。
 * 抽選：建立 → 登記 → 截止 → 開獎 → 入場 → 結算；分批搶購：建立 → 開賣 → 停售 → 配位 → 入場 → 結算。
 */
function EventTimeline({ ev, now, revenue, sold }) {
  const lottery = ev.mode === "lottery";
  const steps = lottery ? ["建立", "登記", "截止", "開獎", "入場", "結算"] : ["建立", "開賣", "停售", "配位", "入場", "結算"];
  const started = now >= ev.startTime;
  const settled = started && revenue === 0n && sold > 0;
  let at;
  if (lottery) {
    at = { Created: 0, Registering: 1, Closed: 2, Drawing: 3, Drawn: 3 }[ev.status] ?? 0;
    if (ev.status === "Drawn" && started) at = settled ? 5 : 4;
  } else {
    at = now < ev.regStart ? 0 : now < ev.regEnd && ev.sold < ev.supply ? 1 : 3;
    if (started) at = settled ? 5 : 4;
  }
  const cancelled = ev.status === "Cancelled";
  return (
    <ol className={`org-timeline${cancelled ? " is-cancelled" : ""}`} aria-label="活動進度">
      {steps.map((label, i) => (
        <li key={label} className={i < at ? "done" : i === at ? "now" : ""} aria-current={i === at && !cancelled ? "step" : undefined}>
          <span className="org-step-no">{String(i + 1).padStart(2, "0")}</span>
          <span>{label}</span>
        </li>
      ))}
      {cancelled && <li className="cancel"><span className="org-step-no">×</span><span>已取消</span></li>}
    </ol>
  );
}

/** 現在該做的事：依狀態只說一件事，並連到有那顆按鈕的區塊（按鈕本身留在原處，不搬動邏輯） */
function NextStep({ ev, now, block, revealExpired, revenue, unclaimed, gates, pending, sold }) {
  let text, to = null, label = null, tone = "";
  const started = now >= ev.startTime;
  if (ev.status === "Cancelled") { text = "活動已取消，已付款的人都可以全額退款，不需要再做任何事。"; tone = "bad"; }
  else if (ev.mode === "lottery" && (ev.status === "Created" || ev.status === "Registering")) {
    if (now < ev.regEnd) text = `登記進行中，${fmtCountdown(ev.regEnd - now)} 後截止。截止後要按「結束登記」。`;
    else { text = "登記已截止，請按「結束登記」，合約會指定開獎區塊。"; to = "#org-flow"; label = "去結束登記"; tone = "go"; }
  } else if (ev.status === "Closed" && revealExpired) { text = "已超過開獎期限，必須取消活動並開放退款。"; to = "#org-flow"; label = "去處理"; tone = "bad"; }
  else if (ev.status === "Closed") {
    text = block <= ev.drawBlock ? `等開獎區塊：還要 ${ev.drawBlock - block + 1} 個區塊，之後上傳種子檔開獎。` : "可以上傳種子檔開獎了。";
    if (block > ev.drawBlock) { to = "#org-flow"; label = "去開獎"; tone = "go"; }
  } else if (ev.status === "Drawing") { text = "種子已公開，請執行排序，完成後就會公布中籤名單。"; to = "#org-flow"; label = "去排序"; tone = "go"; }
  else if (ev.mode === "batch" && now < ev.regStart) text = `${fmtCountdown(ev.regStart - now)} 後開賣，開賣後系統每 ${ev.batchSecs} 秒自動配位。`;
  else if (ev.mode === "batch" && now < ev.regEnd && ev.sold < ev.supply) text = `販售中，系統每 ${ev.batchSecs} 秒自動配位${pending ? `，目前 ${pending} 筆訂單等待配位` : ""}。`;
  else if (!started && gates.length === 0) { text = "還沒有指定驗票人員，活動當天會無法入場驗票。"; to = "#org-gates"; label = "去指定"; tone = "go"; }
  else if (!started) text = `等活動開始（${fmtCountdown(ev.startTime - now)} 後）。開始後才能結算票款。`;
  else if (unclaimed.length > 0) { text = `還有 ${unclaimed.length} 位中籤者未領票，請代為領票，票款才會算進可結算金額。`; to = "#org-money"; label = "去代為領票"; tone = "go"; }
  else if (revenue > 0n) { text = `活動已開始，可以結算票款 ${mec(revenue)}。`; to = "#org-money"; label = "去結算"; tone = "go"; }
  else text = sold > 0 ? "票款都已結算，可以到「錢包」提領。" : "這場沒有賣出票，沒有票款需要結算。";
  return (
    <section className={`org-next ${tone}`} aria-label="現在該做的事">
      <span className="org-next-k">現在該做的事</span>
      <p>{text}</p>
      {to && <a className="btn press" href={to}>{label}</a>}
    </section>
  );
}
