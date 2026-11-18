// O3 活動管理：統計、結束登記、上傳種子開獎、分批排序、驗票人員、取消活動（LT-3～LT-6、EV-3、EV-5、AD-3）
// 分批搶購：各票區銷售、待配位訂單、手動結算
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { HDNodeWallet, isAddress, keccak256 } from "ethers";
import { useApp, useLoad, useNow } from "../lib/app";
import { devMine, devTimeTravel, getEventMeta, putEventMeta } from "../lib/api";
import { zoneMeta } from "./OrgCreate";
import { OrganizerAppeals } from "../components/Transparency";
import { REFUND_REASONS } from "../lib/config";
import { fmtCountdown, fmtTime, loadEvent, loadQueue, loadTickets, mec, priceRange, queryLogs, short, zoneInfo } from "../lib/chain";
import { ErrorBox, Loading, ModeBadge, NeedAccount, StatusBadge } from "../components/ui";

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

  const { data, error, loading } = useLoad(async () => {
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
    const waiting = queue.filter((e, i) => i >= ev.winners && !e.withdrawn && !e.settled).length;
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
        entrants: queue.length,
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
    try {
      const doc = JSON.parse(await file.text());
      if (!doc.seed || keccak256(doc.seed) !== ev.seedCommit) return notify("error", "這個種子檔不屬於這場活動（與建立時的承諾不符）", 6000);
      const rc = await send((c) => c.revealSeed(ev.id, doc.seed), { pending: "公開種子中…", success: "種子已公開，開始排序" });
      if (rc) await drawAll(); // 公開種子後直接接著排序，主辦方不用再按一次
    } catch {
      notify("error", "無法讀取種子檔，請確認檔案正確");
    }
  }

  async function drawAll() {
    setDrawing(true);
    for (let i = 0; i < 100; i++) {
      const s = Number(await contract.statusOf(ev.id));
      if (s !== 3) break;
      const rc = await send((c) => c.draw(ev.id, 50), { pending: `排序中（第 ${i + 1} 批）…`, success: "排序完成" });
      if (!rc) break;
    }
    setDrawing(false);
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

  function addGate(addr) {
    if (!isAddress(addr)) return notify("error", "請輸入正確的錢包地址");
    send((c) => c.setGate(ev.id, addr, true), { success: "已新增驗票人員" });
    setGateInput("");
  }

  const demoGate = isLocal ? HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, "m/44'/60'/0'/0/2").address : null;

  return (
    <>
      <div className="row between">
        <h1 style={{ margin: 0 }}>{meta?.title || `活動 #${ev.id}`}</h1>
        <div className="row" style={{ gap: 6 }}><ModeBadge ev={ev} /><StatusBadge ev={ev} /></div>
      </div>
      <p className="muted small">
        活動 #{ev.id} · {priceRange(ev)} · {ev.supply} 張 · 每人限購 {ev.maxPerPerson} · 轉讓 {ev.transferLimit} 次 · 抽成 {ev.royaltyBps / 100}%
        {ev.onePerHolder && " · 一人一張入場"}{ev.mode === "batch" && ` · 每 ${ev.batchSecs} 秒一批`}
      </p>
      <div className="row" style={{ marginBottom: 12 }}>
        <Link className="btn small" to={`/org/${ev.id}/risk`}>AI 風險儀表板</Link>
        <Link className="btn small ghost" to={`/verify/${ev.id}`}>公開驗證頁</Link>
        <Link className="btn small ghost" to={`/e/${ev.id}`}>粉絲看到的頁面</Link>
      </div>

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

      <div className="card">
        <h2>抽選流程</h2>
        <ol className="list small">
          <li>登記：{fmtTime(ev.regStart)} – {fmtTime(ev.regEnd)} {ev.status === "Registering" && (ev.regEnd > now ? <span className="badge brand">{fmtCountdown(ev.regEnd - now)} 後截止</span> : <span className="badge warn">已截止，可以結束登記</span>)}</li>
          <li>結束登記：截止後任何人都可以按，合約會指定 5 個區塊後的區塊作為開獎區塊</li>
          <li>上傳種子開獎：期限 {fmtTime(ev.revealDeadline)}，逾期活動自動取消、全額退款</li>
          <li>分批排序：處理完所有登記者後，前 {ev.supply} 名中籤，其餘依序候補</li>
        </ol>
        {(ev.status === "Registering" || ev.status === "Created") && (
          <button className="btn block" disabled={now < ev.regEnd} onClick={() => send((c) => c.closeRegistration(ev.id), { success: "登記已結束" })}>
            {now < ev.regEnd ? `結束登記（${fmtCountdown(ev.regEnd - now)} 後可按）` : "結束登記"}
          </button>
        )}
        {ev.status === "Closed" && !revealExpired && (
          <div className="stack">
            <p className="small">開獎區塊 #{ev.drawBlock}，目前區塊 #{block}。{block <= ev.drawBlock ? `還要等 ${ev.drawBlock - block + 1} 個區塊。` : "可以上傳種子了。"}</p>
            <label className="btn block" style={{ cursor: block > ev.drawBlock ? "pointer" : "not-allowed", opacity: block > ev.drawBlock ? 1 : 0.45 }}>
              上傳種子檔並開獎
              <input type="file" accept="application/json" hidden disabled={block <= ev.drawBlock} onChange={(e) => e.target.files[0] && reveal(e.target.files[0])} />
            </label>
          </div>
        )}
        {ev.status === "Closed" && revealExpired && (
          <button className="btn danger block" onClick={() => send((c) => c.cancelIfNotRevealed(ev.id), { success: "活動已取消，登記者可全額退款" })}>已逾期未開獎：取消活動並開放退款</button>
        )}
        {ev.status === "Drawing" && (
          <button className="btn block" disabled={drawing} onClick={drawAll}>{drawing ? "排序中…" : `執行排序（已處理 ${ev.drawCursor}/${stats.entrants}）`}</button>
        )}
        {ev.status === "Drawn" && <div className="notice ok">抽選完成。<Link to={`/verify/${ev.id}`}>任何人都可以在公開驗證頁重算結果 →</Link></div>}
      </div>

        </>
      )}

      <div className="card">
        <h2>驗票人員</h2>
        <ul className="list small">
          {gates.length === 0 && <li className="muted">尚未指定</li>}
          {gates.map((g) => (
            <li key={g} className="row between">
              <code>{g}</code>
              <button className="btn small ghost" onClick={() => send((c) => c.setGate(ev.id, g, false), { success: "已移除" })}>移除</button>
            </li>
          ))}
        </ul>
        <div className="row" style={{ marginTop: 8 }}>
          <input style={{ flex: 1, minWidth: 0 }} value={gateInput} onChange={(e) => setGateInput(e.target.value.trim())} placeholder="驗票錢包地址 0x…" />
          <button className="btn small" onClick={() => addGate(gateInput)}>新增</button>
        </div>
        {demoGate && !gates.includes(demoGate) && <button className="btn small ghost" style={{ marginTop: 8 }} onClick={() => addGate(demoGate)}>加入 demo 驗票帳號</button>}
      </div>

      {ev.status === "Drawn" && now < ev.startTime && <RefundWindowCard ev={ev} now={now} />}

      <OrganizerAppeals eventId={ev.id} />

      <div className="card">
        <h2>款項</h2>
        <p className="small">已售票款 {mec(revenue)}，活動開始（{fmtTime(ev.startTime)}）後才能結算，確保取消時所有人都能全額退款。</p>
        {ev.status === "Drawn" && now >= ev.startTime && unclaimed.length > 0 && (
          <div className="notice" style={{ marginBottom: 10 }}>
            <p className="small" style={{ marginTop: 0 }}>還有 <b>{unclaimed.length}</b> 位中籤者未領票。活動開始後視為成交：代為領票後，票會發到中籤者的錢包，票款才會算進可結算的金額。</p>
            <button className="btn small" onClick={claimAll}>代為領票（{unclaimed.length} 筆）</button>
          </div>
        )}
        <button className="btn ghost block" disabled={ev.status !== "Drawn" || now < ev.startTime || revenue === 0n}
          onClick={() => send((c) => c.settleRevenue(ev.id), { success: "票款已記入你的錢包，可到「錢包」提領" })}>結算票款</button>
      </div>

      {ev.status !== "Cancelled" && now < ev.startTime && (
        <div className="card">
          <h2>取消活動</h2>
          <p className="small">取消後所有已付款者都能領回全額，無法復原。</p>
          <button className="btn danger block" onClick={() => window.confirm("確定取消活動？所有人都會全額退款，且無法復原。") && send((c) => c.cancelEvent(ev.id), { success: "活動已取消" })}>取消活動</button>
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

      <div className="card">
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
          <li>每 {ev.batchSecs} 秒一批：一批結束後，身分驗證服務會自動結算（錨定區塊 → 用區塊雜湊洗牌 → 依序配位，張數不夠的訂單全額退款）</li>
        </ol>
        {batch.pending > 0 ? (
          <div className="stack">
            <p className="small">還有 <b>{batch.pending}</b> 筆訂單等待配位。自動結算沒反應時，可以手動處理（任何人都能按，結果一樣由鏈上亂數決定）。</p>
            <button className="btn ghost block" onClick={() => send((c) => c.settleBatch(ev.id, 40), { pending: "結算中…", success: "已處理一步，還有剩的話請再按一次" })}>手動結算下一步</button>
          </div>
        ) : (
          <div className="notice ok">目前沒有待配位的訂單。<Link to={`/verify/${ev.id}`}>任何人都可以在公開驗證頁重算每一批 →</Link></div>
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
    organizer_name: meta?.organizer_name || "", poster_url: meta?.poster_url || "", notice: meta?.notice || "",
    zones: ev.zones.map((z) => zoneInfo(meta, ev, z.index)).map((z) => ({ name: z.name, color: z.color, obstructed: z.obstructed, note: z.note })),
  });
  const [f, setF] = useState(init);
  const [open, setOpen] = useState(!meta?.title); // 還沒有活動資訊（例如建立時儲存失敗）就直接展開
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));
  const setZoneVal = (i, k, v) => setF((s) => ({ ...s, zones: s.zones.map((z, j) => (j === i ? { ...z, [k]: v } : z)) }));
  const setZone = (i, k) => (e) => setZoneVal(i, k, e.target.value);

  async function save(e) {
    e.preventDefault();
    if (!f.title.trim()) return notify("error", "請填寫活動名稱");
    if (f.poster_url && !/^https:\/\//.test(f.poster_url)) return notify("error", "海報網址必須是 https:// 開頭");
    if (f.zones.some((z) => !z.name.trim())) return notify("error", "請填寫每個票區的名稱");
    if (f.zones.some((z) => z.obstructed && !(z.note || "").trim())) return notify("error", "視線受限的票區請說明哪裡被擋");
    setBusy(true);
    try {
      await putEventMeta(signer, ev.id, {
        title: f.title.trim(), description: f.description, venue: f.venue, organizer_name: f.organizer_name,
        poster_url: f.poster_url.trim(), notice: f.notice,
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
      <div className="card flat row between">
        <span className="small">活動名稱、介紹、海報、購票須知、票區名稱與視線說明可以隨時修改。</span>
        <button className="btn small ghost" onClick={() => { setF(init()); setOpen(true); }}>編輯活動資訊</button>
      </div>
    );
  }
  return (
    <form className="card" onSubmit={save}>
      <h2>編輯活動資訊</h2>
      {!meta?.title && <div className="notice warn" style={{ marginBottom: 12 }}>這場活動還沒有活動資訊（可能是建立時儲存失敗），請補上。</div>}
      <div className="field"><label>活動名稱</label><input value={f.title} onChange={set("title")} maxLength={80} required /></div>
      <div className="field"><label>介紹</label><textarea value={f.description} onChange={set("description")} maxLength={2000} /></div>
      <div className="grid2">
        <div className="field"><label>地點</label><input value={f.venue} onChange={set("venue")} maxLength={120} /></div>
        <div className="field"><label>主辦單位</label><input value={f.organizer_name} onChange={set("organizer_name")} maxLength={60} /></div>
      </div>
      <div className="field"><label>海報圖片網址（選填）</label><input value={f.poster_url} onChange={set("poster_url")} maxLength={500} placeholder="https://…" /></div>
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
    send((c) => c.openRefundWindow(ev.id, u, bps, reason), { pending: "開放退票中…", success: "已開放退票，持票人會在活動頁看到公告" });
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
      <button className="btn ghost block" onClick={submit}>{open ? "更新退票期" : "開放退票"}</button>
    </div>
  );
}
