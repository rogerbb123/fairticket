// F1 活動頁、F2 身分檢查、F3 登記確認／購票
// 售票方式由主辦方決定：抽選（登記 → 截止後鏈上抽選）或分批搶購（開賣後每 N 秒一批，早一批優先、同批隨機）
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Minus, Plus } from "lucide-react";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta, getIdentity, imageUrl, requestPass } from "../lib/api";
import { fmtCountdown, fmtTime, loadEvent, loadMyOrders, loadQueue, loadTickets, mec, priceRange, refundOpen, saleState, seatLabel, waitlistRank, zoneInfo, zoneStock } from "../lib/chain";
import { explainError } from "../lib/errors";
import { ErrorBox, Loading, ModeBadge, StatusBadge } from "../components/ui";
import Ticket from "../components/Ticket";
import { DrawReveal, ZoneMap } from "../components/Motion";
import { markFlip, useFlipIn } from "../lib/motion";
import { posterSrc } from "../data/photos";

export default function EventPage() {
  const { id } = useParams();
  const { contract, address } = useApp();

  const { data, error, loading } = useLoad(async () => {
    const [ev, meta] = await Promise.all([loadEvent(contract, id), getEventMeta(id)]);
    if (!ev) return { ev: null };
    const out = { ev, meta };
    if (ev.mode === "lottery") {
      out.mine = address ? (await contract.positionsOf(id, 0, address)).map(Number) : [];
      if (ev.status === "Drawn" && out.mine.length) {
        const q = await loadQueue(contract, id, 0);
        out.drawn = out.mine.map((p) => ({ en: q[p], rank: waitlistRank(q, ev, p) }));
      }
      return out;
    }
    // 分批搶購：我的訂單、我的座位、我在各票區候補名單的位置
    if (address) {
      const [orders, tickets, positions] = await Promise.all([
        loadMyOrders(contract, id, address),
        loadTickets(contract),
        Promise.all(ev.zones.map((z) => contract.positionsOf(id, z.index, address))),
      ]);
      out.orders = orders;
      out.tickets = tickets.filter((t) => t.eventId === ev.id && t.owner.toLowerCase() === address.toLowerCase());
      // C-20：累計買到的張數（每人上限以每場累計計算）。匿名代號從自己的訂單或票券取得，都沒有時當 0，由合約把關
      const nullifier = orders[0]?.nullifier || out.tickets[0]?.holder;
      out.bought = nullifier ? Number(await contract.bought(id, nullifier)) : 0;
      out.waiting = [];
      for (const z of ev.zones) {
        const pos = positions[z.index].map(Number);
        if (!pos.length) continue;
        const q = await loadQueue(contract, id, z.index);
        for (const p of pos) out.waiting.push({ zone: z.index, entry: q[p], rank: waitlistRank(q, ev, p) });
      }
    }
    out.queueLens = await Promise.all(ev.zones.map((z) => contract.queueLength(id, z.index).then(Number)));
    return out;
  }, [id, address]);
  // 卡片展開：從首頁那張卡片的位置放大成主視覺
  const heroRef = useRef(null);
  useFlipIn(id, heroRef, !!data?.ev);

  if (loading && !data) return <Loading />;
  if (error) return <div className="page"><ErrorBox error={error} /></div>;
  if (!data?.ev) return <div className="page notice">找不到此活動</div>;
  const { ev, meta } = data;
  const start = new Date(ev.startTime * 1000);

  return (
    <div className="page wide event">
      {/* 活動主視覺：有海報用海報（加深色遮罩讓字清楚），沒有就用藍色漸層 */}
      <header ref={heroRef} className={`event-hero${meta?.poster_url ? " has-image" : ""}`} style={meta?.poster_url ? { backgroundImage: `linear-gradient(180deg, var(--poster-shade-a), var(--poster-shade-b)), url("${posterSrc(meta.poster_url)}")` } : undefined}>
        <div className="event-hero__date" aria-hidden>
          <span className="date-d">{start.getDate()}</span>
          <span className="date-m">{start.getMonth() + 1} 月<br />{start.toLocaleString("zh-TW", { weekday: "short" })}</span>
        </div>
        <div className="event-hero__main">
          <div className="event-tags"><ModeBadge ev={ev} /><StatusBadge ev={ev} /></div>
          <h1>{meta?.title || `活動 #${ev.id}`}</h1>
          <p className="event-hero__meta">
            {meta?.organizer_name && <span>{meta.organizer_name}</span>}
            {meta?.venue && <span>{meta.venue}</span>}
            <span>{fmtTime(ev.startTime)} 開始</span>
          </p>
        </div>
        <Link to="/#events" className="event-close press" onClick={() => markFlip(ev.id, heroRef.current)}>回活動列表</Link>
      </header>

      {/* 桌機：左邊說明、右邊購票面板（捲動時固定）；手機：購票在前 */}
      <div className="event-cols">
        <div className="event-buy">
          {ev.mode === "batch" ? <BatchSale ev={ev} meta={meta} data={data} /> : <LotteryFlow ev={ev} meta={meta} mine={data.mine} drawn={data.drawn} />}
        </div>
        <div className="event-info">
          <RefundBanner ev={ev} />
          <EventDetail ev={ev} meta={meta} />
          <Rules ev={ev} meta={meta} />
          {ev.mode === "lottery" && (ev.status === "Drawn" || ev.status === "Drawing") && (
            <Link className="verify-link" to={`/verify/${ev.id}`}>自己驗證這場抽選結果、看透明度報告</Link>
          )}
          {ev.mode === "batch" && ev.orders > 0 && (
            <Link className="verify-link" to={`/verify/${ev.id}`}>自己驗證每一批的配位結果、看透明度報告</Link>
          )}
        </div>
      </div>
    </div>
  );
}

// ═════════════ 身分檢查（F2）：抽選與搶購共用 ═════════════

function useIdentity() {
  const { address, notify } = useApp();
  const [state, setState] = useState({ status: "unknown", identity: null }); // unknown | checking | ok | missing
  useEffect(() => setState({ status: "unknown", identity: null }), [address]);

  async function check() {
    if (!address) {
      notify("error", "請先在右上角選擇帳號");
      return false;
    }
    if (state.status === "ok") return true;
    setState((s) => ({ ...s, status: "checking" }));
    try {
      const idn = await getIdentity(address);
      const ok = idn.hasMeId && idn.kycVerified;
      setState({ status: ok ? "ok" : "missing", identity: idn });
      return ok;
    } catch (e) {
      notify("error", explainError(e));
      setState({ status: "unknown", identity: null });
      return false;
    }
  }
  const markMissing = (code) => setState({ status: "missing", identity: { hasMeId: code !== "NO_ME_ID", kycVerified: false } });
  return { ...state, check, markMissing };
}

function IdentityCard({ identity, onRetry }) {
  return (
    <div className="card">
      <h2>先完成身分驗證</h2>
      {!identity?.hasMeId ? (
        <>
          <p>FairTicket 每位真人每場都有購買上限，所以需要一個 ME ID。</p>
          <ol className="small">
            <li>下載 ME Pass App，建立 ME ID</li>
            <li>完成「進階認證」（證件＋本人驗證）</li>
            <li>在 ME Pass 把這個錢包地址綁定為子帳戶</li>
          </ol>
        </>
      ) : (
        <p>你的 ME ID 還沒完成「進階認證」。請在 ME Pass App 完成證件與本人驗證後再回來。</p>
      )}
      <button className="btn ghost block" onClick={onRetry}>重新檢查</button>
    </div>
  );
}

// ═════════════ 抽選（原流程） ═════════════

/** 多票區抽選：第一志願（必選）、第二志願（可不選） */
function PrefPicker({ ev, meta, pref1, pref2, setPref1, setPref2, allowSecond }) {
  return (
    <div className="pref-picker">
      <ZoneMap zones={ev.zones.map((z) => ({ index: z.index, price: z.price, ...zoneInfo(meta, ev, z.index) }))} value={pref1}
        onPick={(i) => { setPref1(i); if (pref2 === i) setPref2(255); }} />
      <div className="field">
        <label>{allowSecond ? "第一志願" : "想要的票區"}</label>
        <div className="zone-list" role="radiogroup" aria-label="第一志願">
          {ev.zones.map((z) => {
            const info = zoneInfo(meta, ev, z.index);
            const on = pref1 === z.index;
            return (
              <div key={z.index} className={`zone-row${on ? " on" : ""}`}>
                <button type="button" role="radio" aria-checked={on} className="zone-pick" onClick={() => { setPref1(z.index); if (pref2 === z.index) setPref2(255); }}>
                  <span className="zone-swatch" style={{ background: info.color }} aria-hidden />
                  <span className="zone-name">{info.name}</span>
                  <span className="zone-price">{mec(z.price)}</span>
                  <span className="badge">{z.supply} 張</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {allowSecond && (
        <div className="field">
          <label htmlFor="pref2">第二志願（第一志願額滿時改配這裡）</label>
          <select id="pref2" value={pref2} onChange={(e) => setPref2(Number(e.target.value))}>
            <option value={255}>不選（第一志願額滿就直接候補）</option>
            {ev.zones.filter((z) => z.index !== pref1).map((z) => <option key={z.index} value={z.index}>{zoneInfo(meta, ev, z.index).name} · {mec(z.price)}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

function LotteryFlow({ ev, meta, mine, drawn }) {
  const { address, signer, send, notify } = useApp();
  const now = useNow();
  const idn = useIdentity();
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

  async function start() {
    if (await idn.check()) setFlow("confirm");
  }

  async function pay() {
    setFlow("paying");
    try {
      const p = await requestPass(signer, ev.id);
      const rc = await send(
        (c) => (canRegister
          ? (multi ? c.registerZones(ev.id, pref1, pref2, p.nullifier, p.expiry, p.pass, { value: payNow }) : c.register(ev.id, p.nullifier, p.expiry, p.pass, { value: ev.price }))
          : c.joinQueue(ev.id, pref1, p.nullifier, p.expiry, p.pass, { value: ev.zones[pref1].price })),
        { pending: "付款處理中…", success: canRegister ? "登記完成！截止後會在鏈上公開抽選" : "已加入候補，有人釋出票就會輪到你" }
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
          title={won ? (won.en.settled ? "中籤，已領票" : "中籤！") : first.en.withdrawn ? "已退出候補，款項已退回" : `候補第 ${first.rank} 位`}
          detail={won ? (won.en.settled ? "到「我的票券」看你的票" : "到「我的票券」領票") : "有人釋出票時，依候補順序以原價配給你"} />
      ) : (
        <PreviewTicket ev={ev} meta={meta} zone={pref1} seat="抽選" />
      )}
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

      {joined ? (
        <div className="notice ok">你已經參加這場活動了。<Link to="/me">到「我的票券」查看狀態</Link></div>
      ) : action && flow === "idle" && idn.status !== "missing" ? (
        <button className="btn block" disabled={idn.status === "checking"} onClick={start}>{idn.status === "checking" ? "正在確認你的 ME ID…" : action}</button>
      ) : null}

      {idn.status === "missing" && <IdentityCard identity={idn.identity} onRetry={start} />}

      {(flow === "confirm" || flow === "paying") && (
        <div className="card">
          <h2>確認{canRegister ? "登記" : "加入候補"}</h2>
          {multi && <PrefPicker ev={ev} meta={meta} pref1={pref1} pref2={pref2} setPref1={setPref1} setPref2={setPref2} allowSecond={canRegister} />}
          <ul className="small">
            <li>現在先預付票價 <b>{mec(canRegister ? payNow : ev.zones[pref1].price)}</b>，另需少量手續費。{multi && canRegister && pref2 !== 255 && "（兩個志願中較高的票價；配到較便宜的票區時，領票會退回差額）"}</li>
            {canRegister ? (
              <li>登記截止後在鏈上公開抽選，任何人都能驗證結果沒被動手腳。</li>
            ) : (
              <li>有人釋出票時，系統依候補順序以原價配給下一位。</li>
            )}
            <li>未中籤會自動留在候補名單，隨時可以退出並<b>全額退款</b>。</li>
            <li>票只能以原價轉讓，入場時用你的手機出示動態入場碼。</li>
          </ul>
          <button className="btn block" disabled={flow === "paying"} onClick={pay}>
            {flow === "paying" ? "處理中…" : `確認並付款 ${mec(canRegister ? payNow : ev.zones[pref1].price)}`}
          </button>
        </div>
      )}

      {flow === "done" && <div className="notice ok">完成！<Link to="/me">到「我的票券」查看</Link></div>}
    </>
  );
}

// ═════════════ 分批搶購 ═════════════

function BatchSale({ ev, meta, data }) {
  const { address, signer, send, notify, refresh, chainNow } = useApp();
  const now = useNow();
  const idn = useIdentity();
  const [zone, setZone] = useState(null);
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
    const t = setInterval(refresh, pendingOrders.length ? 2000 : 4000);
    return () => clearInterval(t);
  }, [selling, pendingOrders.length, nearOpen, refresh]);

  const z = zone != null ? ev.zones[zone] : null;
  const zInfo = z ? zoneInfo(meta, ev, z.index) : null;
  const needAck = !!zInfo?.obstructed && !ackObstructed;
  useEffect(() => setAckObstructed(false), [zone]);
  const maxQty = z ? Math.max(0, Math.min(canBuyMore, z.left, z.accessible ? 2 : 10)) : 0; // 無障礙席：本人＋1 位陪同
  useEffect(() => {
    if (qty > Math.max(1, maxQty)) setQty(Math.max(1, maxQty));
  }, [maxQty, qty]);

  async function buy() {
    if (!z) return;
    setBusy(true);
    try {
      if (!(await idn.check())) return;
      const p = await requestPass(signer, ev.id, { access: z.accessible });
      const batch = Math.floor((chainNow() - ev.regStart) / ev.batchSecs);
      await send((c) => c.order(ev.id, z.index, qty, p.nullifier, p.expiry, p.pass, { value: z.price * BigInt(qty) }), {
        pending: "送出訂單中…",
        success: `已排入第 ${batch + 1} 批，電腦配位中…`,
      });
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") idn.markMissing(e.code);
      else notify("error", explainError(e));
    } finally {
      setBusy(false);
    }
  }

  async function joinWaitlist(zi) {
    if (!(await idn.check())) return;
    try {
      const p = await requestPass(signer, ev.id, { access: ev.zones[zi].accessible });
      await send((c) => c.joinQueue(ev.id, zi, p.nullifier, p.expiry, p.pass, { value: ev.zones[zi].price }), {
        pending: "加入候補中…", success: "已加入候補，有人釋出票就會以原價配給你",
      });
    } catch (e) {
      if (e.code === "NO_ME_ID" || e.code === "KYC_INCOMPLETE") idn.markMissing(e.code);
      else notify("error", explainError(e));
    }
  }

  const inWaitlist = new Set(waiting.filter((w) => !w.entry.withdrawn && !w.entry.settled).map((w) => w.zone));
  const filled = orders.filter((o) => o.state === "filled");
  const lost = orders.filter((o) => o.state === "refunded");
  const last = orders[orders.length - 1];

  return (
    <>
      {last && !pendingOrders.length ? (
        <DrawReveal storageKey={`reveal-b-${ev.id}-${address}-${filled.length}-${lost.length}`} won={filled.length > 0} number={last.batch + 1}
          title={filled.length ? `搶到了：${tickets.map((t) => seatLabel(meta, ev, t)).join("、") || "已配位"}` : "這次沒搶到"}
          detail={filled.length ? `第 ${last.batch + 1} 批配位完成` : "已全額退款到「錢包」，售完的票區可以排原價候補"} />
      ) : (
        <PreviewTicket ev={ev} meta={meta} zone={zone ?? 0} seat="電腦配位" />
      )}
      {/* 開賣資訊 */}
      <div className={`sale-banner ${sale.key}`}>
        {sale.key === "upcoming" ? (
          <>
            <div className="sale-banner__k">開賣倒數</div>
            <div className="sale-banner__clock">{clock(ev.regStart - now)}</div>
            <div className="small">{fmtTime(ev.regStart)} 開賣 · 每 {ev.batchSecs} 秒一批</div>
          </>
        ) : selling ? (
          <>
            <div className="sale-banner__k">販售中{currentBatch < 100 && ` · 現在是第 ${currentBatch + 1} 批`}</div>
            <div className="sale-banner__clock small-clock">{ev.supply - ev.sold} 張可購買</div>
            <div className="small">{fmtTime(ev.regEnd)} 停售 · 每 {ev.batchSecs} 秒一批，早一批一定優先</div>
          </>
        ) : sale.key === "soldout" ? (
          <>
            <div className="sale-banner__k">全部售完</div>
            <div className="small">售完的票區可以加入原價候補，有人釋出票時依順序配給你。</div>
          </>
        ) : sale.key === "ended" ? (
          <>
            <div className="sale-banner__k">{now < ev.startTime ? "已停售" : "活動已結束"}</div>
            {now < ev.startTime ? <div className="small">可以加入原價候補，有人釋出票時依順序配給你。</div>
              : <div className="small">有買到票的人，票都在「我的票券」。</div>}
          </>
        ) : (
          <div className="sale-banner__k">活動已取消，已付款的人都能全額退款</div>
        )}
      </div>

      {sale.key === "upcoming" && idn.status !== "missing" && (
        <div className="notice" style={{ marginBottom: 14 }}>
          {idn.status === "ok" ? (
            <>✓ 已確認 ME ID。開賣後選好票區直接按「立即購買」。</>
          ) : (
            <div className="row between">
              <span>開賣前先確認 ME ID，開賣時就能直接下單。</span>
              <button className="btn small ghost" disabled={idn.status === "checking"} onClick={idn.check}>{idn.status === "checking" ? "確認中…" : "先確認身分"}</button>
            </div>
          )}
        </div>
      )}
      {idn.status === "missing" && <IdentityCard identity={idn.identity} onRetry={idn.check} />}

      {/* 選擇票區 */}
      <div className="card">
        <h2>選擇票區</h2>
        <ZoneMap value={zone} onPick={setZone}
          zones={ev.zones.map((zz) => ({ index: zz.index, price: zz.price, ...zoneInfo(meta, ev, zz.index), disabled: zoneStock(zz).key === "soldout" || sale.key === "cancelled" || sale.key === "ended" }))} />
        <div className="zone-list" role="radiogroup" aria-label="票區">
          {ev.zones.map((zz) => {
            const info = zoneInfo(meta, ev, zz.index);
            const stock = zoneStock(zz);
            const soldout = stock.key === "soldout";
            // 標籤以整場狀態為準：還沒開賣、已停售、已取消時不顯示「熱賣中」
            const tag = zoneTag(ev, sale, now, zz);
            const on = zone === zz.index;
            return (
              <div key={zz.index} className={`zone-row${on ? " on" : ""}${soldout ? " soldout" : ""}`}>
                <button type="button" role="radio" aria-checked={on} disabled={soldout || sale.key === "cancelled" || sale.key === "ended"} className="zone-pick" onClick={() => setZone(zz.index)}>
                  <span className="zone-swatch" style={{ background: info.color }} aria-hidden />
                  <span className="zone-name">{info.name}</span>
                  <span className="zone-price">{mec(zz.price)}</span>
                  <span className={`badge ${tag.tone}`}>{tag.label}</span>
                  {info.obstructed && <span className="badge warn zone-obs-badge">視線部分受限</span>}
                  {zz.accessible && <span className="badge ok zone-obs-badge">無障礙席・可帶 1 位陪同</span>}
                </button>
                {info.obstructed && <p className="zone-obs-text small">視線受限：{info.note || "部分座位視線受限"}</p>}
                {(soldout || sale.key === "ended") && ev.status !== "Cancelled" && now < ev.startTime && (
                  <div className="zone-wait">
                    {inWaitlist.has(zz.index) ? (
                      <span className="badge warn">你在候補名單中</span>
                    ) : (
                      <>
                        <span className="muted small">候補 {data.queueLens?.[zz.index] ?? 0} 人</span>
                        <button className="btn small ghost" onClick={() => joinWaitlist(zz.index)}>加入候補 {mec(zz.price)}</button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {(selling || sale.key === "upcoming") && (
          <div className="buy-box">
            <div className="row between">
              <span className="small">張數 <span className="muted">（每人限購 {ev.maxPerPerson} 張（每場累計）{canBuyMore < ev.maxPerPerson ? `，你還能買 ${canBuyMore} 張` : ""}）</span></span>
              <div className="stepper">
                <button type="button" aria-label="減少" disabled={qty <= 1} onClick={() => setQty((q) => Math.max(1, q - 1))}><Minus size={16} /></button>
                <span aria-live="polite">{qty}</span>
                <button type="button" aria-label="增加" disabled={!z || qty >= maxQty} onClick={() => setQty((q) => q + 1)}><Plus size={16} /></button>
              </div>
            </div>
            {z?.accessible && (
              <p className="hint">無障礙席需要先通過無障礙資格確認。最多 2 張：第 2 張是陪同票，陪同者和你一起入場；無障礙席不能轉讓給別人。</p>
            )}
            {zInfo?.obstructed && (
              <label className="check obs-ack">
                <input type="checkbox" checked={ackObstructed} onChange={(e) => setAckObstructed(e.target.checked)} />
                <span>我已了解「{zInfo.name}」視線部分受限：{zInfo.note || "部分座位視線受限"}。</span>
              </label>
            )}
            <button className="btn block buy-btn" disabled={!selling || !z || maxQty < 1 || busy || idn.status === "checking" || needAck} onClick={buy}>
              {sale.key === "upcoming" ? `${clock(ev.regStart - now)} 後開賣`
                : !z ? "請先選擇票區"
                : canBuyMore < 1 ? "已達限購張數"
                : needAck ? "請先確認視線受限說明"
                : busy ? "送出中…"
                : `立即購買 ${qty} 張 · ${mec(z.price * BigInt(qty))}`}
            </button>
            <p className="hint">同一批（{ev.batchSecs} 秒內）送出的訂單公平隨機配位，早一批一定優先。沒搶到會全額退款到「錢包」。</p>
          </div>
        )}
      </div>

      {/* 我的訂單與座位 */}
      {(orders.length > 0 || tickets.length > 0 || waiting.length > 0) && (
        <div className="card">
          <h2>我的訂單</h2>
          <ul className="list">
            {orders.map((o, i) => (
              <OrderRow key={i} ev={ev} meta={meta} o={o} now={now} />
            ))}
            {waiting.map((w) => (
              <li key={`w${w.zone}-${w.entry.position}`} className="row between">
                <span>{zoneInfo(meta, ev, w.zone).name} 候補</span>
                {w.entry.settled ? <span className="badge ok">已配到票</span> : w.entry.withdrawn ? <span className="badge">已退出並退款</span> : <span className="badge warn">候補第 {w.rank} 位</span>}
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
              {ev.onePerHolder && tickets.filter((t) => !t.companion).length > 1 && <p className="hint">本場一人只能入場一張：多買的 {tickets.filter((t) => !t.companion).length - 1} 張請在活動前到「我的票券」分給朋友。</p>}
            </>
          )}
        </div>
      )}
    </>
  );
}

// ═════════════ 活動詳細（KKTIX 式）：資訊框、段落導覽、介紹、分段內容、票區與票價、座位圖 ═════════════

function EventDetail({ ev, meta }) {
  const now = useNow();
  const sections = meta?.sections || [];
  const seatmap = imageUrl(meta?.seatmap_url);
  const showMap = !!seatmap || ev.zones.length > 1;
  const sale = ev.mode === "batch" ? saleState(ev, now) : null;
  const links = [
    meta?.description && ["ev-intro", "活動介紹"],
    ...sections.map((x, i) => [`ev-sec-${i}`, x.title]),
    ["ev-zones", "票區與票價"],
    showMap && ["ev-seatmap", "座位圖"],
    ["ev-rules", "購票須知"],
  ].filter(Boolean);
  return (
    <>
      <dl className="event-facts-box">
        <div><dt>時間</dt><dd>{fmtTime(ev.startTime)} 開始</dd></div>
        {meta?.venue && <div><dt>地點</dt><dd>{meta.venue}</dd></div>}
        {meta?.organizer_name && <div><dt>主辦</dt><dd>{meta.organizer_name}</dd></div>}
        <div><dt>售票方式</dt><dd>{ev.mode === "batch" ? `分批搶購，每 ${ev.batchSecs} 秒一批` : "實名登記抽選"}</dd></div>
      </dl>
      <nav className="event-tabs" aria-label="活動內容">
        {links.map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
      </nav>
      {meta?.description && (
        <section id="ev-intro" className="ev-sec">
          <h2>活動介紹</h2>
          <p className="event-desc prose">{meta.description}</p>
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
      <section id="ev-zones" className="ev-sec">
        <h2>票區與票價</h2>
        <div className="scroll-x">
          <table className="table price-table">
            <thead><tr><th>票區</th><th>票價</th><th>張數</th>{sale && <th>狀態</th>}</tr></thead>
            <tbody>
              {ev.zones.map((z) => {
                const info = zoneInfo(meta, ev, z.index);
                const tag = sale ? zoneTag(ev, sale, now, z) : null;
                return (
                  <tr key={z.index}>
                    <td><span className="zone-swatch inline" style={{ background: info.color }} aria-hidden /> {info.name}
                      {info.obstructed && <span className="badge warn" style={{ marginLeft: 8 }}>視線部分受限</span>}
                      {z.accessible && <span className="badge ok" style={{ marginLeft: 8 }}>無障礙席</span>}</td>
                    <td className="num">{mec(z.price)}</td>
                    <td className="num">{z.supply}</td>
                    {tag && <td><span className={`badge ${tag.tone}`}>{tag.label}</span></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="hint">每人限購 {ev.maxPerPerson} 張。票只能原價轉讓，賣完可以排原價候補。</p>
      </section>
      {showMap && (
        <section id="ev-seatmap" className="ev-sec">
          <h2>座位圖</h2>
          {seatmap ? <img className="seatmap-img" src={seatmap} alt={`${meta?.title || "活動"}座位圖`} loading="lazy" />
            : <><ZoneMap zones={ev.zones.map((z) => ({ index: z.index, price: z.price, ...zoneInfo(meta, ev, z.index) }))} value={null} onPick={() => {}} />
              <p className="hint">主辦方沒有提供座位圖，這是依票價畫的示意圖：越貴越靠近舞台。</p></>}
          {ev.zones.map((z) => zoneInfo(meta, ev, z.index)).filter((z) => z.obstructed).map((z) => (
            <p key={z.name} className="zone-obs-text small">{z.name}視線受限：{z.note || "部分座位視線受限"}</p>
          ))}
        </section>
      )}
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

/** 購票欄上方的票券預覽：選哪個票區，票面就換成那個票區；跟著滑鼠傾斜 */
function PreviewTicket({ ev, meta, zone, seat }) {
  const info = zoneInfo(meta, ev, zone || 0);
  const top = ev.zones.length > 1 && ev.zones.every((z) => z.price <= ev.zones[zone || 0].price);
  const ribbon = ev.zones[zone || 0]?.accessible ? "無障礙" : top ? "VIP" : null;
  return (
    <div className="preview-ticket">
      <Ticket title={meta?.title || `活動 #${ev.id}`} start={ev.startTime} venue={meta?.venue} zone={info.name} seat={seat}
        holder="你的名字" color={info.color} ribbon={ribbon} poster={posterSrc(meta?.poster_url)} compact />
    </div>
  );
}

function OrderRow({ ev, meta, o, now }) {
  const { send } = useApp();
  const name = zoneInfo(meta, ev, o.zone).name;
  const batchEnd = ev.regStart + (o.batch + 1) * ev.batchSecs;
  const late = o.state === "pending" && now > batchEnd + 12;
  return (
    <li className="stack">
      <div className="row between">
        <span>{name} × {o.qty} {o.batch < 100 && <span className="muted small">· 第 {o.batch + 1} 批</span>}</span>
        {o.state === "pending" ? (
          <span className="badge brand"><span className="dot-pulse" aria-hidden />{now < batchEnd ? "等這一批結束…" : "電腦配位中…"}</span>
        ) : o.state === "filled" ? (
          <span className="badge ok">已配位</span>
        ) : (
          <span className="badge">沒搶到，已全額退款</span>
        )}
      </div>
      {late && (
        <button className="btn small ghost" onClick={() => send((c) => c.settleBatch(ev.id, 40), { pending: "配位中…", success: "已處理，若還沒出結果請再按一次" })}>
          自動配位較慢，自己按一下立即配位
        </button>
      )}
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
      {ev.refundFeeBps === 0 ? "全額退款" : `退回原價扣 ${ev.refundFeeBps / 100}% 手續費`}。退出的票會以原價配給候補的人。
    </div>
  );
}

// ═════════════ 購票規則 ═════════════

function Rules({ ev, meta }) {
  const royalty = ev.royaltyBps / 100;
  return (
    <div className="rules-block ev-sec" id="ev-rules">
      <h2>購票須知</h2>
      <ul className="small rules">
        {ev.mode === "batch" ? (
          <li><b>分批搶購：</b>開賣後每 {ev.batchSecs} 秒為一批。早一批一定先配位；同一批之內用鏈上亂數公平洗牌，搶票程式快幾毫秒、或出較高手續費都沒有好處。</li>
        ) : (
          <li><b>抽選：</b>登記期間誰先誰後都一樣，截止後用鏈上亂數公開抽選。沒中籤自動候補，可隨時全額退款。{ev.zones.length > 1 && "多個票區時依抽選順序配位：第一志願滿了改配第二志願，配到較便宜的票區會退差額。"}</li>
        )}
        <li><b>限購：</b>每位真人（ME ID）每場累計最多 {ev.maxPerPerson} 張，換錢包也一樣。轉給朋友的票仍算在額度內；釋出的票被別人接手後、或在退票期內退票後，可以再買；被主辦方取消的票不退還額度。</li>
        <li>
          <b>轉讓：</b>只能以原價以下轉給有 ME ID 的朋友，每人 {ev.transferLimit} 次
          {ev.maxPerPerson > 1 && "；買多張的人另外可以分票（張數 − 1 次）"}，主辦方抽成 {royalty}%。也可以釋出到候補池，系統以原價配給下一位。
        </li>
        {ev.onePerHolder && <li><b>一人一張入場：</b>同一位持票人只能用一張票入場，多買的票必須在活動前分給朋友。</li>}
        {ev.mode === "batch" && ev.zones.some((z) => z.accessible) && <li><b>無障礙席：</b>需通過無障礙資格確認，與一般票同時開賣、同樣分批；每人可買本人＋1 位陪同。</li>}
        {ev.mode === "batch" && <li><b>售完或停售後：</b>可以加入該票區的原價候補。售完後被釋出的票只配給候補的人，不會放回去讓人搶；還沒人接手的票可以隨時取回。</li>}
      </ul>
      {meta?.notice && <p className="small" style={{ whiteSpace: "pre-wrap", marginBottom: 0 }}>{meta.notice}</p>}
      {ev.mode === "batch" && <p className="hint">票價 {priceRange(ev)}。</p>}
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
