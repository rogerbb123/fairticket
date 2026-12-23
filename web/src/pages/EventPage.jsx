import { orderSeatStates } from "../lib/orderSeats";
import { isId } from "../lib/ids";
// F1 活動頁（介紹＋售票卡）、F2 身分檢查、F3 登記確認／購票（獨立的選位購買頁 /e/:id/buy）
// 售票方式由主辦方決定：抽選（登記 → 截止後鏈上抽選）或分批搶購（開賣後每 N 秒一批，早一批優先、同批隨機）
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Minus, Plus } from "lucide-react";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta, imageUrl, requestPass } from "../lib/api";
import { fmtCountdown, fmtTime, loadEvent, loadMyOrders, loadQueue, loadTickets, loadTransfersOut, mec, priceRange, queryLogs, refundOpen, saleState, seatLabel, waitlistRank, zoneInfo, zoneLabel, zoneStock, ticketNo } from "../lib/chain";
import { explainError } from "../lib/errors";
import { TxButton, ErrorBox, Loading, ModeBadge, StatusBadge, openPicker } from "../components/ui";
import { DrawReveal } from "../components/Motion";
import { SeatMap, ZoneCards, tierRows, zoneGroups } from "../components/SeatMap";
import { areaSummary } from "../lib/tiers";
import { markFlip, useFlipIn, useTilt, CountUp, useReveal } from "../lib/motion";
import { posterSrc } from "../data/photos";
import { categoryLabel } from "../lib/categories";
import Gallery from "../components/Gallery";

/** buy：選位購買頁（/e/:id/buy）；否則是活動介紹頁 */
export default function EventPage({ buy = false }) {
  const { id } = useParams();
  const { contract, address, cfg } = useApp();

  const { data, error, loading } = useLoad(async () => {
    if (!isId(id)) return { ev: null };
    const [ev, meta] = await Promise.all([loadEvent(contract, id), getEventMeta(id)]);
    if (!ev) return { ev: null };
    const out = { ev, meta };
    if (ev.mode === "lottery") {
      out.mine = address ? (await contract.positionsOf(id, 0, address)).map(Number) : [];
      if (ev.status === "Drawn" && out.mine.length) {
        const q = await loadQueue(contract, id, 0);
        out.drawn = out.mine.map((p) => ({ en: q[p], rank: waitlistRank(q, ev, p) }));
        // 領過票、但票已經不在手上又轉出過：顯示「已轉讓」而不是「已領票」
        if (out.drawn.some((d) => d.en.settled)) {
          const me = address.toLowerCase();
          const [tickets, sent] = await Promise.all([loadTickets(contract), loadTransfersOut(contract, cfg.deployBlock, address, ev.id)]);
          out.transferred = sent.length > 0 && !tickets.some((t) => t.eventId === ev.id && t.owner.toLowerCase() === me);
        }
      }
      return out;
    }
    // 分批搶購：我的訂單、我的座位、我在各票區候補名單的位置
    if (address) {
      const [orders, tickets, [pz, pp], sent, filled, claimed] = await Promise.all([
        loadMyOrders(contract, id, address),
        loadTickets(contract),
        contract.positionsAll(id, address),
        loadTransfersOut(contract, cfg.deployBlock, address, ev.id),
        queryLogs(contract, contract.filters.OrderFilled(id, null, address), cfg.deployBlock),
        queryLogs(contract, contract.filters.TicketClaimed(id), cfg.deployBlock),
      ]);
      out.orders = orders;
      out.transferredOut = sent.length > 0;
      out.tickets = tickets.filter((t) => t.eventId === ev.id && t.owner.toLowerCase() === address.toLowerCase());
      out.orderSeats = orderSeatStates(orders, filled, claimed, out.tickets);
      // C-20：累計買到的張數（每人上限以每場累計計算）。匿名代號從自己的訂單或票券取得，都沒有時當 0，由合約把關
      const nullifier = orders[0]?.nullifier || out.tickets[0]?.holder;
      out.bought = nullifier ? Number(await contract.bought(id, nullifier)) : 0;
      out.waiting = [];
      // 只讀自己有候補的票區
      for (const zone of [...new Set(pz.map(Number))]) {
        const q = await loadQueue(contract, id, zone);
        pz.forEach((z, k) => { if (Number(z) === zone) out.waiting.push({ zone, entry: q[Number(pp[k])], rank: waitlistRank(q, ev, Number(pp[k])) }); });
      }
    }
    const [lengths, heads] = await contract.zoneQueues(id);
    out.queueLens = ev.zones.map(() => 0);
    const queuedZones = ev.zones.filter((z) => lengths[z.index] > heads[z.index]);
    // 空名單不用逐區讀取；大型場館分組查詢，避免同時送出數百個請求。
    for (let start = 0; start < queuedZones.length; start += 6) {
      await Promise.all(queuedZones.slice(start, start + 6).map(async (z) => {
        const q = await loadQueue(contract, id, z.index);
        out.queueLens[z.index] = q.slice(q.head).filter((e) => !e.withdrawn && !e.settled && e.assigned === 255).length;
      }));
    }
    return out;
  }, [id, address]);
  // 卡片展開：從首頁那張卡片的位置放大成主視覺
  const heroRef = useRef(null);
  useFlipIn(id, heroRef, !!data?.ev);
  const info = useReveal([!!data?.ev, buy]);
  // 分批搶購選到的票區：左邊座位圖與右邊清單共用
  const [zone, setZone] = useState(null);

  if (loading && !data) return <Loading shape="event" />;
  if (error) return <div className="page"><ErrorBox error={error} /></div>;
  if (!data?.ev) return <div className="page notice">找不到此活動</div>;
  const { ev, meta } = data;
  const start = new Date(ev.startTime * 1000);

  if (buy) {
    const pickFromMap = ev.mode === "batch" ? (i) => { setZone(i); jumpToBuy(); } : undefined;
    return (
      <div className="page wide event buy-page">
        <header className="buy-head">
          {meta?.poster_url ? <img className="buy-head-art" src={posterSrc(meta.poster_url)} alt="" /> : <span className="buy-head-art" aria-hidden />}
          <div className="buy-head-main">
            <div className="event-tags"><ModeBadge ev={ev} /><StatusBadge ev={ev} /></div>
            <h1>{meta?.title || `活動 #${ev.id}`}</h1>
            <p className="meta-row small">
              <span>{fmtTime(ev.startTime)} 開始</span>
              {meta?.venue && <span>{meta.venue}</span>}
            </p>
          </div>
          <Link to={`/e/${ev.id}`} className="btn small ghost press buy-back">回活動介紹</Link>
        </header>
        {/* 桌機：左邊座位圖（捲動時固定）、右邊選區域與購買；手機：座位圖在選區域上方 */}
        <div className="buy-cols">
          <div className="buy-map">
            <SeatMap image={imageUrl(meta?.seatmap_url)} zones={zoneItems(ev, meta)} value={pickFromMap ? zone : null} onPick={pickFromMap} always />
          </div>
          <div className="buy-panel">
            {ev.mode === "batch" ? <BatchSale ev={ev} meta={meta} data={data} zone={zone} setZone={setZone} onMapPick={pickFromMap} /> : <LotteryFlow ev={ev} meta={meta} mine={data.mine} drawn={data.drawn} transferred={data.transferred} />}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page wide event">
      {/* 活動主視覺：有海報用海報（加深色遮罩讓字清楚），沒有就用舞台燈漸層 */}
      <header ref={heroRef} className={`event-hero${meta?.poster_url ? " has-image" : ""}`} style={meta?.poster_url ? { backgroundImage: `linear-gradient(180deg, var(--poster-shade-a), var(--poster-shade-b)), url("${posterSrc(meta.poster_url)}")` } : undefined}>
        <div className="event-hero__date" aria-hidden>
          <span className="date-d">{start.getDate()}</span>
          <span className="date-m">{start.getMonth() + 1} 月<br />{start.toLocaleString("zh-TW", { weekday: "short" })}</span>
        </div>
        <div className="event-hero__main">
          <div className="event-tags">
            {meta?.category && <Link to={`/events?cat=${meta.category}`} className="badge cat">{categoryLabel(meta.category)}</Link>}
            <ModeBadge ev={ev} /><StatusBadge ev={ev} />
          </div>
          <h1>{meta?.title || `活動 #${ev.id}`}</h1>
          <p className="event-hero__meta">
            {meta?.organizer_name && <span>{meta.organizer_name}</span>}
            {meta?.venue && <span>{meta.venue}</span>}
            <span>{fmtTime(ev.startTime)} 開始</span>
          </p>
        </div>
        <Link to="/events" className="event-close press" onClick={() => markFlip(ev.id, heroRef.current)}>全部活動</Link>
      </header>

      {/* 桌機：左邊介紹、右邊售票卡；手機：售票卡在前。選位與購買在另一頁 */}
      <div className="event-cols">
        <div className="event-buy">
          <SaleCard ev={ev} meta={meta} data={data} />
        </div>
        <div className="event-info" ref={info}>
          <RefundBanner ev={ev} />
          <EventDetail ev={ev} meta={meta} />
          <Rules ev={ev} meta={meta} />
          {ev.mode === "lottery" && (ev.status === "Drawn" || ev.status === "Drawing") && (
            <Link className="btn ghost verify-link" to={`/verify/${ev.id}`}>驗證抽選結果 →</Link>
          )}
          {ev.mode === "batch" && ev.orders > 0 && (
            <Link className="btn ghost verify-link" to={`/verify/${ev.id}`}>驗證配位結果 →</Link>
          )}
        </div>
      </div>
    </div>
  );
}

/** 介紹頁右邊的售票卡：狀態、倒數、票價，一顆按鈕進選位購買頁；買過或登記過的人看到自己的狀態 */
function SaleCard({ ev, meta, data }) {
  const now = useNow();
  let state, clockTo = null, cta = null, mine = null;
  if (ev.mode === "batch") {
    const sale = saleState(ev, now);
    const owned = (data.tickets || []).length;
    const pending = (data.orders || []).filter((o) => o.state === "pending").length;
    if (owned) mine = `你已經有 ${owned} 張票`;
    else if (pending) mine = "你的訂單配位中";
    if (sale.key === "upcoming") { state = "開賣倒數"; clockTo = ev.regStart; cta = "進入搶購頁"; }
    else if (sale.key === "selling") { state = `販售中，還有 ${ev.supply - ev.sold} 張`; cta = "立即搶購"; }
    else if (sale.key === "soldout") { state = "全部售完"; cta = now < ev.startTime ? "加入候補" : null; }
    else if (sale.key === "ended") { state = now < ev.startTime ? "已停售" : "活動已結束"; cta = now < ev.startTime ? "加入候補" : null; }
    else state = "活動已取消，已付款的人都能全額退款";
    if (Math.max(owned, data.bought || 0) >= ev.maxPerPerson) { cta = null; mine = "已達限購張數"; }
  } else {
    const joined = (data.mine || []).length > 0;
    if (joined) mine = ev.status === "Drawn" ? "你有參加，開獎結果在登記頁" : "你已經登記這場抽選";
    if (ev.status === "Created") { state = "開放登記倒數"; clockTo = ev.regStart; cta = "進入登記頁"; }
    else if (ev.status === "Registering" && now < ev.regEnd) { state = `登記中，已有 ${ev.entrants} 人`; clockTo = ev.regEnd; cta = joined ? "查看我的登記" : "前往登記抽選"; }
    else if (ev.status === "Registering" || ev.status === "Drawing") { state = "登記已截止，等待開獎"; cta = joined ? "查看我的登記" : null; }
    else if (ev.status === "Drawn") { state = ev.sold >= ev.supply && now < ev.startTime ? "已開獎・票已配完，可排原價候補" : "已開獎"; cta = joined ? "看開獎結果" : now < ev.startTime ? "加入候補" : null; }
    else state = "活動已取消，已付款的人都能全額退款";
  }
  return (
    <div className="sale-card">
      {/* 上面的橫幅已經有海報、名稱、時間，這裡不再放一張小票，票價與票區寫在下面 */}
      <div className="sale-card-body">
        <div className="sale-card-state">{state}</div>
        {clockTo != null && <div className="sale-banner__clock">{clock(clockTo - now)}</div>}
        <dl className="sale-card-facts">
          <div><dt>時間</dt><dd>{fmtTime(ev.startTime)} 開始</dd></div>
          {meta?.venue && <div><dt>地點</dt><dd>{meta.venue}</dd></div>}
          {meta?.organizer_name && <div><dt>主辦</dt><dd>{meta.organizer_name}</dd></div>}
          <div><dt>售票方式</dt><dd>{ev.mode === "batch" ? `分批搶購，每 ${ev.batchSecs} 秒一批` : "實名登記抽選"}</dd></div>
          <div><dt>限購</dt><dd>每人 {ev.maxPerPerson} 張</dd></div>
        </dl>
        <ZonePrices ev={ev} meta={meta} />
        {mine && <div className="notice ok">{mine}，<Link to="/me">到「我的票券」</Link></div>}
        {cta && <Link to={`/e/${ev.id}/buy`} className="btn block buy-btn press">{cta}</Link>}
      </div>
      {/* 手機：售票卡捲過去之後，底部固定一條購買列，隨時按得到 */}
      {cta && (
        <div className="m-buybar">
          <span className="m-buybar-state">{state}</span>
          <Link to={`/e/${ev.id}/buy`} className="btn buy-btn press">{cta}</Link>
        </div>
      )}
    </div>
  );
}

// ═════════════ 身分檢查（F2）：抽選與搶購共用 ═════════════

function useIdentityError(address) {
  const [error, setError] = useState(null);
  return {
    error: error?.address === address ? error.code : null,
    markMissing: (code) => setError({ address, code }),
    clear: () => setError(null),
  };
}

function IdentityCard({ code, onRetry, retryLabel }) {
  return (
    <div className="card">
      <h2>先完成身分驗證</h2>
      {code === "NO_ME_ID" ? (
        <>
          <ol className="small">
            <li>下載 ME Pass App，建立 ME ID</li>
            <li>完成「進階認證」（證件＋本人驗證）</li>
            <li>在 ME Pass 把這個錢包地址綁定為子帳戶</li>
          </ol>
        </>
      ) : (
        <p>請先在 ME Pass App 完成「進階認證」。</p>
      )}
      <button className="btn ghost block" onClick={onRetry}>{retryLabel}</button>
    </div>
  );
}

/** 票區的顯示資訊（座位圖與「請選擇區域」清單用） */
const zoneItems = (ev, meta, extra = () => ({})) =>
  ev.zones.map((z) => ({ index: z.index, price: z.price, accessible: z.accessible, left: z.left, supply: z.supply, ...zoneInfo(meta, ev, z.index), ...extra(z) }));

/** 在座位圖點了票區：捲到購買按鈕並把焦點移過去 */
function jumpToBuy() {
  requestAnimationFrame(() => {
    const b = document.querySelector(".buy-panel .buy-btn");
    if (!b) return;
    b.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
    b.focus({ preventScroll: true });
  });
}

/** 購買頁在手機上：座位圖放在選區域上方（電腦版在左欄） */
function InlineSeatMap({ ev, meta, value, extra, onPick }) {
  return (
    <div className="smap-inline">
      <SeatMap image={imageUrl(meta?.seatmap_url)} value={value} zones={zoneItems(ev, meta, extra)} onPick={onPick} />
    </div>
  );
}

// ═════════════ 抽選（原流程） ═════════════

/** 多票區抽選：第一志願（必選）、第二志願（可不選） */
function PrefPicker({ ev, meta, pref1, pref2, setPref1, setPref2, allowSecond }) {
  return (
    <div className="pref-picker">
      <InlineSeatMap ev={ev} meta={meta} value={pref1} />
      <div className="field">
        <label>{allowSecond ? "第一志願：請選擇區域" : "請選擇區域"}</label>
        <ZoneCards items={zoneItems(ev, meta)} value={pref1} label="第一志願" onPick={(i) => { setPref1(i); if (pref2 === i) setPref2(255); }}
          chip={(z) => ({ sub: `${ev.zones.find((x) => x.index === z.index).supply} 張`, tone: "", disabled: false })}
          groupSub={(g) => `共 ${g.zones.reduce((s, z) => s + ev.zones.find((x) => x.index === z.index).supply, 0)} 張`} />
      </div>
      {allowSecond && (
        <div className="field">
          <label htmlFor="pref2">第二志願（第一志願額滿時改配這裡）</label>
          <select id="pref2" value={pref2} onChange={(e) => setPref2(Number(e.target.value))}>
            <option value={255}>不選（第一志願額滿就直接候補）</option>
            {tierRows(zoneItems(ev, meta)).map(({ index }) => ev.zones.find((z) => z.index === index)).filter((z) => z.index !== pref1).map((z) => <option key={z.index} value={z.index}>{zoneLabel(meta, ev, z.index)}，{mec(z.price)}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

function LotteryFlow({ ev, meta, mine, drawn, transferred }) {
  const { address, signer, send, notify, cfg } = useApp();
  const now = useNow();
  const idn = useIdentityError(address);
  const [flow, setFlow] = useState("idle"); // idle | confirm | paying | done
  const multi = ev.zones.length > 1;
  const [pref1, setPref1] = useState(0);
  const [pref2, setPref2] = useState(255);
  const prefPrice = (a, b) => { const p = ev.zones[a].price; const q = b === 255 ? 0n : ev.zones[b].price; return q > p ? q : p; };
  const payNow = canRegisterFn() && multi ? prefPrice(pref1, pref2) : ev.price;
  function canRegisterFn() { return ev.status === "Registering" && now < ev.regEnd; }

  const canRegister = ev.status === "Registering" && now < ev.regEnd;
  const canJoinQueue = ev.status === "Drawn" && now < ev.startTime;
  const action = canRegister ? "登記抽選" : canJoinQueue ? "加入候補" : null;
  const joined = mine.length > 0;

  function start() {
    if (!signer) { openPicker(); return notify("info", "請先選擇帳號"); }
    idn.clear();
    setFlow("confirm");
  }

  async function pay() {
    setFlow("paying");
    try {
      const p = await requestPass(signer, ev.id, { config: cfg });
      const rc = await send(
        (c) => (canRegister
          ? (multi ? c.registerZones(ev.id, pref1, pref2, p.nullifier, p.expiry, p.pass, { value: payNow }) : c.register(ev.id, p.nullifier, p.expiry, p.pass, { value: ev.price }))
          : c.joinQueue(ev.id, pref1, p.nullifier, p.expiry, p.pass, { value: ev.zones[pref1].price })),
        { context: "purchase", pending: "付款處理中…", success: canRegister ? "登記完成！截止後會在鏈上公開抽選" : "已加入候補，有人釋出票就會輪到你" }
      );
      setFlow(rc ? "done" : "confirm");
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") {
        idn.markMissing(e.code);
        setFlow("idle");
      } else {
        notify("error", explainError(e));
        setFlow("confirm");
      }
    }
  }

  const won = drawn?.find((d) => d.en.assigned !== 255);
  const first = won || drawn?.[0];
  return (
    <>
      {first ? (
        <DrawReveal storageKey={`reveal-l-${ev.id}-${address}`} won={!!won} number={first.en.position + 1}
          title={won ? (won.en.settled ? (transferred ? "中籤，票已轉讓" : "中籤，已領票") : "中籤！") : first.en.withdrawn ? "已退出候補，款項已退回" : `候補第 ${first.rank} 位`}
          detail={won ? (won.en.settled ? (transferred ? "這張票已經轉給別人，紀錄在「我的票券」" : "到「我的票券」看你的票") : "到「我的票券」領票") : "有人釋出票時，依候補順序以原價配給你"} />
      ) : (
        <PreviewTicket ev={ev} meta={meta} zone={pref1} />
      )}
      {/* 抽選票券（C2）：跟分批搶購同一張米色票面 */}
      <div className="buy-ticket lottery-ticket">
      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat"><div className="k">票價</div><div className="v">{multi ? priceRange(ev) : mec(ev.price)}</div></div>
        <div className="stat"><div className="k">總張數</div><div className="v">{ev.supply}</div></div>
        <div className="stat"><div className="k">已登記</div><div className="v">{ev.entrants} 人</div></div>
        <div className="stat">
          <div className="k">{ev.status === "Created" ? "開放登記" : ev.status === "Registering" ? "登記截止" : "活動開始"}</div>
          <div className="v" style={{ fontSize: "1rem" }}>
            {fmtCountdown((ev.status === "Created" ? ev.regStart : ev.status === "Registering" ? ev.regEnd : ev.startTime) - now)}
          </div>
        </div>
      </div>

      {drawn?.some((d) => d.en.withdrawn) ? (
        <div className="notice">你已退出這區的候補，退出後不能再排</div>
      ) : joined ? (
        <div className="notice ok">你已經參加這場活動了。<Link to="/me">到「我的票券」查看狀態</Link></div>
      ) : action && flow === "idle" && !idn.error ? (
        <button className="btn block buy-btn" onClick={start}>{action}</button>
      ) : null}

      {idn.error && <IdentityCard code={idn.error} onRetry={start} retryLabel="返回購票確認" />}

      {(flow === "confirm" || flow === "paying") && (
        <div className="card">
          <h2>確認{canRegister ? "登記" : "加入候補"}</h2>
          {multi && <PrefPicker ev={ev} meta={meta} pref1={pref1} pref2={pref2} setPref1={setPref1} setPref2={setPref2} allowSecond={canRegister} />}
          <ul className="small">
            <li>預付 <b>{mec(canRegister ? payNow : ev.zones[pref1].price)}</b>{multi && canRegister && pref2 !== 255 && "（較高的志願票價，配到較便宜的會退差額）"}</li>
            <li>沒中籤自動候補，隨時可退出並<b>全額退款</b></li>
          </ul>
          <button className="btn block buy-btn" disabled={flow === "paying"} aria-busy={flow === "paying"} onClick={pay}>
            {flow === "paying" ? "處理中…" : `確認並付款 ${mec(canRegister ? payNow : ev.zones[pref1].price)}`}
          </button>
        </div>
      )}

      {flow === "done" && !joined && <div className="notice ok">完成！<Link to="/me">到「我的票券」查看</Link></div>}
      </div>
    </>
  );
}

// ═════════════ 分批搶購 ═════════════

// 通行證有效 10 分鐘（pass-service PASS_TTL_SEC）；開賣前 9 分鐘內先拿，開賣後至少還有 1 分鐘可用
const PREFETCH_SECS = 540;

function BatchSale({ ev, meta, data, zone, setZone, onMapPick }) {
  const { address, signer, contract, send, notify, refresh, chainNow, cfg } = useApp();
  const now = useNow();
  const idn = useIdentityError(address);
  // 開賣前先拿好的通行證（W2a）：腳本會在開賣前備好，真人也要，否則開賣瞬間大家一起擠身分驗證服務
  const [ready, setReady] = useState(null); // { p, access, address }
  const [preparing, setPreparing] = useState(false);
  useEffect(() => setReady(null), [address]);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [ackObstructed, setAckObstructed] = useState(false);
  const orders = data.orders || [];
  const tickets = data.tickets || [];
  const waiting = data.waiting || [];
  const sale = saleState(ev, now);
  const selling = sale.key === "selling";
  const pendingOrders = orders.filter((o) => o.state === "pending");
  const pendingQty = pendingOrders.reduce((s, o) => s + o.qty, 0);
  const owned = tickets.length;
  const canBuyMore = Math.max(0, ev.maxPerPerson - Math.max(owned, data.bought || 0) - pendingQty);
  const currentBatch = now >= ev.regStart ? Math.floor((now - ev.regStart) / ev.batchSecs) : -1;

  // 販售中、或有訂單在配位時自動更新（剩餘張數、配位結果）
  const nearOpen = sale.key === "upcoming" && ev.regStart - now < 5;
  useEffect(() => {
    if (!selling && !pendingOrders.length && !nearOpen) return;
    // 每次更新約 20 多個鏈上查詢，同一個網路每分鐘上限 600 次：背景分頁不更新（切回來立刻補一次），沒有訂單在等時放慢
    const poll = () => { if (!document.hidden) refresh(); };
    const t = setInterval(poll, pendingOrders.length ? 2000 : nearOpen ? 4000 : 8000);
    document.addEventListener("visibilitychange", poll);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", poll); };
  }, [selling, pendingOrders.length, nearOpen, refresh]);

  // 訂單從「配位中」變成搶到或退款時跳通知（不然只有送出時通知一次，配好位要自己看）
  const seenStates = useRef(null);
  const stateKey = `${address}|${orders.map((o) => o.state).join()}`;
  useEffect(() => {
    const [who] = stateKey.split("|");
    const before = seenStates.current;
    seenStates.current = { who, states: orders.map((o) => o.state) };
    if (!before || before.who !== who) return;
    const done = orders.filter((o, i) => before.states[i] === "pending" && o.state !== "pending");
    if (!done.length) return;
    const got = done.filter((o) => o.state === "filled");
    if (got.length) notify("success", `搶到了！${got.map((o) => `${zoneLabel(meta, ev, o.zone)} ${o.qty} 張`).join("、")}，座位在「我的票券」`);
    else notify("info", "這次沒搶到，已全額退款到「錢包」");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey]);

  const z = zone != null ? ev.zones[zone] : null;
  const zInfo = z ? zoneInfo(meta, ev, z.index) : null;
  const needAck = !!zInfo?.obstructed && !ackObstructed;
  const zSoldout = !!z && zoneStock(z).key === "soldout";
  const zWait = !!z && (zSoldout || sale.key === "ended") && ev.status !== "Cancelled" && now < ev.startTime;
  useEffect(() => setAckObstructed(false), [zone]);
  const maxQty = z ? Math.max(0, Math.min(canBuyMore, z.left, z.accessible ? 2 : 10)) : 0; // 無障礙席：本人＋1 位陪同
  useEffect(() => {
    if (qty > Math.max(1, maxQty)) setQty(Math.max(1, maxQty));
  }, [maxQty, qty]);

  async function buy() {
    if (!z) return;
    if (!signer) { openPicker(); return notify("info", "請先選擇帳號"); }
    idn.clear();
    setBusy(true);
    try {
      const usable = ready && ready.address === address && ready.access === z.accessible && ready.p.expiry - chainNow() > 30;
      const p = usable ? ready.p : await requestPass(signer, ev.id, { config: cfg, access: z.accessible });
      await send((c) => c.order(ev.id, z.index, qty, p.nullifier, p.expiry, p.pass, { value: z.price * BigInt(qty) }), {
        pending: "送出訂單中…", context: "purchase",
        // 實際批次看交易被包進的區塊時間，從合約的 Ordered 事件讀，不用按下時的時間推算
        success: (rc) => {
          const log = rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "Ordered");
          const b = log ? Number(log.args.batch) : Infinity;
          return b < 100 ? `已排入第 ${b + 1} 批，電腦配位中…` : "已送出訂單，排隊配位中…";
        },
      });
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") idn.markMissing(e.code);
      else notify("error", explainError(e));
    } finally {
      setBusy(false);
    }
  }

  async function prepare() {
    if (!signer) { openPicker(); return notify("info", "請先選擇帳號"); }
    idn.clear();
    setPreparing(true);
    try {
      const access = !!z?.accessible;
      setReady({ p: await requestPass(signer, ev.id, { config: cfg, access }), access, address });
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") idn.markMissing(e.code);
      else notify("error", explainError(e));
    } finally {
      setPreparing(false);
    }
  }

  async function joinWaitlist(zi) {
    if (!signer) { openPicker(); return notify("info", "請先選擇帳號"); }
    idn.clear();
    try {
      const p = await requestPass(signer, ev.id, { config: cfg, access: ev.zones[zi].accessible });
      await send((c) => c.joinQueue(ev.id, zi, p.nullifier, p.expiry, p.pass, { value: ev.zones[zi].price }), {
        pending: "加入候補中…", context: "purchase", success: "已加入候補，有人釋出票就會以原價配給你",
      });
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") idn.markMissing(e.code);
      else notify("error", explainError(e));
    }
  }

  const exitedWaitlist = new Set(waiting.filter((w) => w.entry.withdrawn).map((w) => w.zone));
  const inWaitlist = new Set(waiting.filter((w) => !w.entry.withdrawn && !w.entry.settled).map((w) => w.zone));
  const filled = orders.filter((o) => o.state === "filled");
  const lost = orders.filter((o) => o.state === "refunded");
  const last = orders[orders.length - 1];

  return (
    <>
      {last && !pendingOrders.length ? (
        <DrawReveal storageKey={`reveal-b-${ev.id}-${address}-${filled.length}-${lost.length}`} won={filled.length > 0} number={tickets[tickets.length - 1]?.tokenId} verb="配位" formatNumber={ticketNo}
          title={filled.length ? `搶到了：${tickets.map((t) => seatLabel(meta, ev, t)).join("、") || "已配位"}` : "這次沒搶到"}
          detail={filled.length ? (last.batch < 100 ? `第 ${last.batch + 1} 批配位完成` : "配位完成") : "已全額退款到「錢包」，售完的票區可以排原價候補"} />
      ) : (
        <PreviewTicket ev={ev} meta={meta} zone={zone} qty={qty} />
      )}
      {/* 購票票券（C2）：上半是開賣資訊，撕線下面選區域與購買 */}
      <div className="buy-ticket">
      <div className={`sale-banner ${sale.key}`}>
        {sale.key === "upcoming" ? (
          <>
            <div className="sale-banner__k">開賣倒數</div>
            <div className="sale-banner__clock">{clock(ev.regStart - now)}</div>
            <div className="small">{fmtTime(ev.regStart)} 開賣</div>
          </>
        ) : selling ? (
          <>
            <div className="sale-banner__k">販售中{currentBatch < 100 && ` · 現在是第 ${currentBatch + 1} 批`}</div>
            <div className="sale-banner__clock small-clock"><CountUp value={ev.supply - ev.sold} /> 張可購買</div>
            <div className="small">{currentBatch < 100 && `本批還剩 ${ev.batchSecs - ((now - ev.regStart) % ev.batchSecs)} 秒 · `}{fmtTime(ev.regEnd)} 停售</div>
          </>
        ) : sale.key === "soldout" ? (
          <>
            <div className="sale-banner__k">全部售完</div>
          </>
        ) : sale.key === "ended" ? (
          <div className="sale-banner__k">{now < ev.startTime ? "已停售" : "活動已結束"}</div>
        ) : (
          <div className="sale-banner__k">活動已取消，已付款的人都能全額退款</div>
        )}
      </div>

      {sale.key === "upcoming" && !idn.error && (
        <div className="notice" style={{ marginBottom: 14 }}>
          {ready && ready.address === address ? (
            <>✓ 購票驗證完成，開賣後只需要確認付款。</>
          ) : ev.regStart - now <= PREFETCH_SECS ? (
            <div className="row between">
              <span>先完成購票驗證，開賣時就能直接下單。</span>
              <button className="btn small ghost" disabled={preparing} onClick={prepare}>{preparing ? "驗證中…" : "完成購票驗證"}</button>
            </div>
          ) : (
            <>開賣前 {Math.round(PREFETCH_SECS / 60)} 分鐘開放購票驗證。</>
          )}
        </div>
      )}
      {idn.error && <IdentityCard code={idn.error} onRetry={idn.clear} retryLabel="返回購票" />}

      {/* 選擇區域：價位卡＋區塊格子；售完的區可以選來加入候補 */}
      <div className="card pick-card">
        <h2>請選擇區域</h2>
        <InlineSeatMap ev={ev} meta={meta} value={zone} extra={(zz) => ({ disabled: zoneStock(zz).key === "soldout" })} onPick={onMapPick} />
        <ZoneCards items={zoneItems(ev, meta)} value={zone} onPick={setZone} label="票區"
          chip={(it) => {
            const zz = ev.zones.find((x) => x.index === it.index);
            const stock = zoneStock(zz);
            const soldout = stock.key === "soldout";
            // 標籤以整場狀態為準：還沒開賣、已停售、已取消時不顯示剩餘張數
            const tag = zoneTag(ev, sale, now, zz);
            return {
              sub: selling && !soldout ? stock.label : tag.label,
              tone: soldout ? "soldout" : selling && stock.key === "few" ? "few" : "",
              disabled: sale.key === "cancelled" || (now >= ev.startTime && (soldout || sale.key === "ended")),
            };
          }}
          groupSub={(g) => {
            const zs = g.zones.map((z) => ev.zones.find((x) => x.index === z.index));
            return selling ? zoneStock({ left: zs.reduce((s, z) => s + z.left, 0), supply: zs.reduce((s, z) => s + z.supply, 0) }).label : zoneTag(ev, sale, now, ev.zones.find((x) => x.index === g.zones[0].index)).label;
          }} />

        {/* 底部購買列：選到的區、注意事項（無障礙、視線受限要勾選）、購買或加入候補，都在同一塊 */}
        {zWait && (
          <div className="buy-bar">
            <div className="buy-bar-sum">
              <b>{zoneLabel(meta, ev, z.index)}</b>
              <small>這區已{zSoldout ? "售完" : "停售"}，候補 {data.queueLens?.[z.index] ?? 0} 人</small>
            </div>
            {exitedWaitlist.has(z.index)
              ? <p className="buy-bar-note">你已退出這區的候補，退出後不能再排</p>
              : inWaitlist.has(z.index)
              ? <p className="buy-bar-note"><span className="badge warn">你在這區的候補名單中</span></p>
              : <TxButton className="btn block buy-btn press" onClick={() => joinWaitlist(z.index)}>加入候補 {mec(z.price)}</TxButton>}
          </div>
        )}

        {(selling || sale.key === "upcoming") && !zSoldout && (
          <div className={`buy-bar${z ? "" : " is-idle"}`}>
            <div className="buy-bar-sum">
              <b>{z ? `${zoneLabel(meta, ev, z.index)}，${qty} 張` : "還沒選區域"}</b>
              <small>每人限購 {ev.maxPerPerson} 張（每場累計）{canBuyMore < ev.maxPerPerson ? `，你還能買 ${canBuyMore} 張` : ""}</small>
            </div>
            <div className="stepper">
              <button type="button" aria-label="減少" disabled={qty <= 1} onClick={() => setQty((q) => Math.max(1, q - 1))}><Minus size={16} /></button>
              <span aria-live="polite">{qty}</span>
              <button type="button" aria-label="增加" disabled={!z || qty >= maxQty} onClick={() => setQty((q) => q + 1)}><Plus size={16} /></button>
            </div>
            {z?.accessible && <p className="buy-bar-note small">無障礙席，可帶 1 位陪同</p>}
            {zInfo?.obstructed && (
              <label className="check obs-ack buy-bar-note">
                <input type="checkbox" checked={ackObstructed} onChange={(e) => setAckObstructed(e.target.checked)} />
                <span>我已了解視線部分受限：{zInfo.note || "部分座位視線受限"}。</span>
              </label>
            )}
            <button className="btn block buy-btn" disabled={!selling || !z || maxQty < 1 || busy || needAck || !!idn.error} aria-busy={busy} onClick={buy}>
              {sale.key === "upcoming" ? `${clock(ev.regStart - now)} 後開賣`
                : !z ? "請先選擇區域"
                : canBuyMore < 1 ? "已達限購張數"
                : needAck ? "請先確認視線受限說明"
                : busy ? "送出中…"
                : `立即購買 ${qty} 張，${mec(z.price * BigInt(qty))}`}
            </button>
          </div>
        )}
      </div>
      </div>

      {/* 我的訂單與座位 */}
      {(orders.length > 0 || tickets.length > 0 || waiting.length > 0) && (
        <section className="my-orders">
          <h2>我的訂單</h2>
          <ul className="mo-list">
            {orders.map((o, i) => (
              <OrderRow key={i} ev={ev} meta={meta} o={o} now={now} seatState={data.orderSeats?.[i]} />
            ))}
            {waiting.map((w) => (
              <li key={`w${w.zone}-${w.entry.position}`} className="mo-item" style={{ "--zone": zoneInfo(meta, ev, w.zone).color }}>
                <div className="mo-main">
                  <span className="mo-kind">候補</span>
                  <b className="mo-zone">{zoneLabel(meta, ev, w.zone)}</b>
                </div>
                <div className="mo-stub">
                  {w.entry.settled ? (tickets.length || !data.transferredOut ? <span className="mo-status ok">已配到票</span> : <span className="mo-status">已轉讓</span>)
                    : w.entry.withdrawn ? <><span className="mo-status">已退出</span><small>已全額退款</small></>
                    : <><span className="mo-status">候補第 {w.rank} 位</span><small>有人釋出時依序以原價配給</small></>}
                </div>
              </li>
            ))}
          </ul>
          {tickets.length > 0 && (
            <>
              <h3 style={{ marginTop: 14 }}>我的座位</h3>
              <div className="seat-chips">
                {tickets.map((t) => (
                  <Link key={t.tokenId} to={`/ticket/${t.tokenId}`} className="seat-chip" style={{ "--zone": zoneInfo(meta, ev, t.zone).color }}>
                    {seatLabel(meta, ev, t)}{t.used && <span className="muted"> · 已入場</span>}
                  </Link>
                ))}
              </div>
              {ev.onePerHolder && tickets.filter((t) => !t.companion).length > 1 && <p className="hint">本場一人只能入場一張，多的請在活動前分給朋友。</p>}
            </>
          )}
        </section>
      )}
    </>
  );
}

/** 活動介紹裡的座位圖（只給人看；選區在購買頁） */
function SeatMapSection({ ev, meta }) {
  const seatmap = imageUrl(meta?.seatmap_url);
  return (
    <section id="ev-seatmap" className="ev-sec ev-map">
      <h2>座位圖</h2>
      {/* 主辦方沒上傳座位圖、只有一個票區（全區）時也畫示意圖 */}
      <SeatMap image={seatmap} zones={zoneItems(ev, meta)} always />
      {ev.zones.map((z) => zoneInfo(meta, ev, z.index)).filter((z) => z.obstructed).map((z) => (
        <p key={z.name} className="zone-obs-text small">{z.name}視線受限：{z.note || "部分座位視線受限"}</p>
      ))}
    </section>
  );
}

// ═════════════ 活動詳細（KKTIX 式）：資訊框、段落導覽、介紹、分段內容、票區與票價、座位圖 ═════════════

/** 售票卡裡的票區與票價：一列一個價位（同價位的小區合併），寫票價、張數與狀態 */
function ZonePrices({ ev, meta }) {
  const now = useNow();
  const sale = ev.mode === "batch" ? saleState(ev, now) : null;
  return (
    <div className="zone-prices">
      <div className="zone-prices-head">票區與票價</div>
      <ul>
        {zoneGroups(zoneItems(ev, meta)).map((g) => {
          const zs = g.zones.map((x) => ev.zones.find((z) => z.index === x.index));
          const z0 = g.zones[0];
          const supply = zs.reduce((n, z) => n + z.supply, 0);
          const left = zs.reduce((n, z) => n + z.left, 0);
          const tag = !sale ? null : left === 0 ? zoneStock({ left: 0, supply }) : zoneTag(ev, sale, now, zs.reduce((a, b) => (b.left > a.left ? b : a)));
          const areas = g.zones.length > 1 ? g.zones.map((x) => x.name) : z0.areas.map((a) => a.name);
          return (
            <li key={g.key}>
              <span className="zone-swatch inline" style={{ background: z0.color }} aria-hidden />
              <span className="zp-name">
                <b>{g.name}</b>
                <small>{[areas.length > 0 && areaSummary(areas), `共 ${supply} 張`, g.zones.some((x) => x.obstructed) && "視線部分受限", z0.accessible && "無障礙席"].filter(Boolean).join("・")}</small>
              </span>
              <span className="zp-right">
                <b>{mec(g.price)}</b>
                {tag && <span className={`zone-state ${tag.tone}`}>{tag.label}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function EventDetail({ ev, meta }) {
  const sections = meta?.sections || [];
  const links = [
    ["ev-seatmap", "座位圖"],
    meta?.description && ["ev-intro", "活動介紹"],
    meta?.gallery?.length > 0 && ["ev-gallery", "相簿"],
    ...sections.map((x, i) => [`ev-sec-${i}`, x.title]),
    ["ev-rules", "購票須知"],
  ].filter(Boolean);
  return (
    <>
      <nav className="event-tabs" aria-label="活動內容">
        {links.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
      </nav>
      <SeatMapSection ev={ev} meta={meta} />
      {meta?.description && (
        <section id="ev-intro" className="ev-sec">
          <h2>活動介紹</h2>
          <p className="event-desc prose">{meta.description}</p>
        </section>
      )}
      {meta?.gallery?.length > 0 && (
        <section id="ev-gallery" className="ev-sec">
          <h2>相簿</h2>
          <Gallery images={meta.gallery} title={meta.title || `活動 #${ev.id}`} />
        </section>
      )}
      {sections.map((x, i) => (
        <section key={i} id={`ev-sec-${i}`} className="ev-sec">
          <h2>{x.title}</h2>
          {x.text && <p className="prose">{x.text}</p>}
          {x.images?.length > 0 && (
            <div className={`sec-gallery n${Math.min(x.images.length, 4)}`}>
              {x.images.map((u, k) => <img key={k} src={imageUrl(u)} alt={`${x.title} 圖 ${k + 1}`} loading="lazy" decoding="async" />)}
            </div>
          )}
        </section>
      ))}
    </>
  );
}

/** 票區狀態標籤：以整場售票狀態為準，開賣中才看各區庫存 */
function zoneTag(ev, sale, now, z) {
  const stock = zoneStock(z);
  if (stock.key === "soldout" || sale.key === "selling") return stock;
  if (sale.key === "upcoming") return { tone: "brand", label: "即將開賣" };
  if (sale.key === "cancelled") return { tone: "bad", label: "已取消" };
  return { tone: "", label: now < ev.startTime ? "已停售" : "已結束" };
}

/** C2 小票：購票時顯示選定票區、張數與合計（即時更新）；沒傳 qty（抽選）且還沒選區時顯示票區數、限購與票價 */
function PreviewTicket({ ev, meta, zone, qty }) {
  const tilt = useTilt(5);
  const selected = zone != null ? ev.zones[zone] : null;
  const poster = posterSrc(meta?.poster_url);
  const d = new Date(ev.startTime * 1000);
  return (
    <div className="preview-ticket tiltable" {...tilt}>
      <div className="tilt-target">
      <div className="preview-poster">
        {poster && <img src={poster} alt="" />}
        <div>
          <h3>{meta?.title || `活動 #${ev.id}`}</h3>
          <p>{d.getMonth() + 1}/{d.getDate()}（{d.toLocaleString("zh-TW", { weekday: "narrow" })}）{d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}{meta?.venue && `・${meta.venue}`}</p>
        </div>
      </div>
      <dl className="preview-stub" aria-live="polite">
        {qty == null && !selected ? (
          <>
            <div><dt>票區</dt><dd>{ev.zones.length} 個</dd></div>
            <div><dt>限購</dt><dd>{ev.maxPerPerson} 張</dd></div>
            <div><dt>票價</dt><dd>{priceRange(ev)}</dd></div>
          </>
        ) : (
          <>
            <div><dt>區</dt><dd key={`z${zone}`} className="swap">{selected ? zoneLabel(meta, ev, zone) : "還沒選"}</dd></div>
            <div><dt>張數</dt><dd key={`q${qty}`} className="swap">{qty ?? 1} 張</dd></div>
            <div><dt>合計</dt><dd key={`t${zone}-${qty}`} className="swap">{selected ? mec(selected.price * BigInt(qty ?? 1)) : "—"}</dd></div>
          </>
        )}
      </dl>
      <i className="tk-glare" aria-hidden />
      </div>
    </div>
  );
}

const ORDER_STEPS = ["送出", "排隊", "配位", "完成"];

/** 一筆訂單畫成一張小票：左邊訂單內容與進度、右邊票根放狀態（跟 C1 列表同一套設計） */
function OrderRow({ ev, meta, o, now, seatState }) {
  const { send } = useApp();
  const zone = zoneInfo(meta, ev, o.zone);
  const batchEnd = ev.regStart + (o.batch + 1) * ev.batchSecs;
  const late = o.state === "pending" && now > batchEnd + 12;
  const queued = now < batchEnd;
  const step = o.state === "filled" ? ORDER_STEPS.length : queued ? 1 : 2; // 目前在第幾步；完成時全部亮
  return (
    <li className="mo-item" style={{ "--zone": zone.color }}>
      <div className="mo-main">
        <span className="mo-kind">{o.batch < 100 ? `第 ${o.batch + 1} 批` : "訂單"}</span>
        <b className="mo-zone">{zone.name}</b>
        <span className="mo-meta">{o.qty} 張・{mec(ev.zones[o.zone].price * BigInt(o.qty))}</span>
        {o.state !== "refunded" && (
          <ol className="mo-steps" aria-label="訂單進度">
            {ORDER_STEPS.map((s, i) => (
              <li key={s} className={i < step ? "done" : i === step ? "now" : ""} aria-current={i === step ? "step" : undefined}>{s}</li>
            ))}
          </ol>
        )}
        {late && (
          <TxButton className="btn small ghost mo-retry" onClick={() => send((c) => c.settleBatch(ev.id, 40), { pending: "配位中…", success: "已處理，若還沒出結果請再按一次" })}>
            自動配位較慢，自己按一下立即配位
          </TxButton>
        )}
      </div>
      <div className="mo-stub">
        {o.state === "pending" ? (
          <><span className="mo-status brand"><span className="dot-pulse" aria-hidden />{queued ? "排隊中" : "電腦配位中"}</span><small>{queued ? "這一批結束後開始配位" : "通常幾秒內完成"}</small></>
        ) : o.state === "filled" ? (
          <><span className="mo-status ok">{seatState === "gone" ? "已配位・已釋出、轉出或退票" : seatState === "partial" ? "已配位・部分已轉出或退票" : "已配位"}</span><small>{seatState === "held" || seatState === "partial" ? "目前持有的座位在下方「我的座位」" : "到「我的票券」查看票券去向"}</small></>
        ) : (
          <><span className="mo-status">沒搶到</span><small>已全額退款</small></>
        )}
      </div>
    </li>
  );
}

// ═════════════ 退票公告 ═════════════

function RefundBanner({ ev }) {
  const now = useNow();
  if (!refundOpen(ev, now)) return null;
  return (
    <div className="notice warn" style={{ marginBottom: 14 }}>
      <b>主辦方開放退票</b>：{fmtTime(ev.refundUntil)} 前，持票人可以到「我的票券」自行退票，
      {ev.refundFeeBps === 0 ? "全額退款" : `退回原價扣 ${ev.refundFeeBps / 100}% 手續費`}。
    </div>
  );
}

// ═════════════ 購票規則 ═════════════

function Rules({ ev, meta }) {
  const royalty = ev.royaltyBps / 100;
  return (
    <div className="rules-block ev-sec" id="ev-rules">
      <h2>購票須知</h2>
      <ul className="rules ev-rules-list">
        {ev.mode === "batch" ? (
          <li><b>分批搶購</b>每 {ev.batchSecs} 秒為一批次，依批次先後配票；同一批次內隨機分配座位。</li>
        ) : (
          <li><b>抽選</b>報名截止後公開抽選，未中籤者自動列入候補，可隨時申請全額退款。</li>
        )}
        <li><b>限購</b>每人每場限購 {ev.maxPerPerson} 張，以 ME ID 實名計算，更換錢包不另計。</li>
        <li>
          <b>轉讓</b>
          <span>{ev.transferLimit === 0 && ev.maxPerPerson <= 1
            ? "不開放指定轉讓，可將票券釋出給候補者。"
            : <>僅限以原價轉讓，{ev.transferLimit === 0 ? "不開放一般轉讓" : `每人限 ${ev.transferLimit} 次`}{ev.maxPerPerson > 1 && `；購買多張時，每多 1 張可${ev.transferLimit === 0 ? "" : "多"}轉讓 1 次`}。主辦方收取 {royalty}% 轉讓手續費。</>}</span>
        </li>
        {ev.onePerHolder && <li><b>實名入場</b>每人限持 1 張票入場，代購的票券請於活動開始前轉讓給同行者。</li>}
        {ev.mode === "batch" && ev.zones.some((z) => z.accessible) && <li><b>無障礙席</b>須通過資格確認，可攜 1 名陪同者。</li>}
        {ev.mode === "batch" && <li><b>候補</b>售完後可登記候補，釋出的票券以原價依序配給。</li>}
      </ul>
      {meta?.notice && <p className="small" style={{ whiteSpace: "pre-wrap", marginBottom: 0 }}>{meta.notice}</p>}
    </div>
  );
}

/** 倒數：時:分:秒 */
function clock(sec) {
  if (sec <= 0) return "00:00:00";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n) => String(n).padStart(2, "0");
  return d > 0 ? `${d} 天 ${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}:${pad(s)}`;
}
