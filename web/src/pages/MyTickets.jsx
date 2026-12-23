// F4 我的票券：每場活動的狀態與可做的事（抽選登記、搶購訂單、各票區候補、持有的票與座位）
import { Link } from "react-router-dom";
import { loadBurners, useApp, useLoad } from "../lib/app";
import { listEventMeta, requestPass } from "../lib/api";
import { fmtTime, loadAllEvents, loadMyOrders, loadTransfersOut, loadQueue, loadTickets, mec, queryLogs, refundOpen, seatLabel, short, ticketNo, waitlistRank, zoneInfo } from "../lib/chain";
import { useEffect, useRef, useState } from "react";
import { useTilt } from "../lib/motion";
import { QRCodeSVG } from "qrcode.react";
import Mascot from "../components/Mascot";
import { posterSrc } from "../data/photos";
import { AppealBox, reasonLabel } from "../components/Transparency";
import { KIND } from "../lib/relay";
import { explainError } from "../lib/errors";
import { TxButton, EmptyState, ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function MyTickets() {
  return (
    <div className="page mid">
      <h1 className="page-title">我的票券</h1>
      <NeedAccount>
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { contract, address, signer, send, act, notify, cfg, chainNow, account } = useApp();
  const me = address.toLowerCase();
  // 票面上的持票人名稱：和右上角帳號選單顯示的一樣
  const holder = (account?.kind === "demo" && cfg?.demoAccounts?.find((d) => d.index === account.index)?.label)
    || (account?.kind === "burner" && loadBurners().find((b) => b.id === account.id)?.name) || short(address);
  const { data, error, loading } = useLoad(async () => {
    const [events, metas, tickets, revokedLogs, sentOut] = await Promise.all([
      loadAllEvents(contract), listEventMeta().catch(() => []), loadTickets(contract),
      queryLogs(contract, contract.filters.TicketRevoked(), cfg.deployBlock),
      loadTransfersOut(contract, cfg.deployBlock, address),
    ]);
    // 被主辦方取消的票（事件記錄當時的持票錢包）
    const myRevoked = revokedLogs.filter((l) => l.args.wallet.toLowerCase() === me)
      .map((l) => ({ eventId: Number(l.args.eventId), tokenId: Number(l.args.tokenId), reasonCode: Number(l.args.reasonCode) }));
    const metaOf = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    const pooled = tickets.filter((t) => t.inPool && !t.refunded);
    const sellers = await Promise.all(pooled.map((t) => contract.poolSeller(t.tokenId)));
    const myPooled = new Set(pooled.filter((_, i) => sellers[i].toLowerCase() === me).map((t) => t.tokenId));
    // 每場活動各自查（候補位置、訂單、手續費），所有活動同時查，不要一場等一場
    const perEvent = await Promise.all(events.map(async (ev) => {
      // 抽選只有票區 0；搶購每個票區各有一份候補名單。一次問出自己在哪些票區有位置，只讀那幾區的名單
      const [[pz, pp], orders, fee] = await Promise.all([
        contract.positionsAll(ev.id, address),
        ev.mode === "batch" ? loadMyOrders(contract, ev.id, address) : [],
        ev.status === "Cancelled" ? contract.returnFees(ev.id, address) : 0n,
      ]);
      const entries = [];
      const zones = [...new Set(pz.map(Number))];
      const queues = await Promise.all(zones.map((zi) => loadQueue(contract, ev.id, zi)));
      zones.forEach((zi, qi) => pz.forEach((z, k) => { if (Number(z) === zi) entries.push({ en: queues[qi][Number(pp[k])], queue: queues[qi] }); }));
      const owned = tickets.filter((t) => t.eventId === ev.id && t.owner.toLowerCase() === me);
      const offers = tickets.filter((t) => t.eventId === ev.id && t.offerTo.toLowerCase() === me);
      const released = tickets.filter((t) => t.eventId === ev.id && myPooled.has(t.tokenId));
      const revoked = myRevoked.filter((r) => r.eventId === ev.id);
      // 已轉讓：轉給朋友或釋出後被候補接手、現在不在自己手上的票
      const transferred = sentOut.filter((x) => x.eventId === ev.id && !owned.some((t) => t.tokenId === x.tokenId))
        .map((x) => ({ ...x, t: tickets.find((t) => t.tokenId === x.tokenId) }));
      // 活動取消：當初退票扣的手續費、轉讓被扣的抽成都可以領回（票已不在手上的人也要看得到）（fee 在上面一起查）
      if (!entries.length && !orders.length && !owned.length && !offers.length && !released.length && !revoked.length && !transferred.length && !fee) return null;
      const meta = metaOf[ev.id];
      return { ev, meta, title: meta?.title || `活動 #${ev.id}`, entries, orders, owned, offers, released, revoked, transferred, fee };
    }));
    const rows = perEvent.filter(Boolean);
    return rows.reverse();
  }, [address]);

  // C-19：取回還沒配對的票。池中位置由後往前找（同一張票可能釋出過不只一次）
  async function reclaim(ev, t) {
    const pool = (await contract.getPool(ev.id, t.zone)).map(Number);
    const i = pool.lastIndexOf(t.tokenId);
    if (i < 0) return notify("error", "這張票的狀態剛剛變了，請重新整理");
    await act(KIND.reclaim, { a: t.tokenId, b: i }, (c) => c.reclaimFromPool(t.tokenId, i), { pending: "取回中…", success: "已取回，票回到你的錢包" });
  }

  async function acceptOffer(ev, t) {
    try {
      const p = await requestPass(signer, ev.id, { config: cfg });
      await send((c) => c.acceptFriendOffer(t.tokenId, p.nullifier, p.expiry, p.pass, { value: t.offerPrice }), {
        pending: "接收票券中…", success: "已收到票券",
      });
    } catch (e) {
      notify("error", explainError(e));
    }
  }

  if (loading && !data) return <Loading shape="rows" count={2} />;
  if (error) return <ErrorBox error={error} />;
  if (!data.length) return <EmptyState title="你還沒有參加任何活動" text="買到的票、登記與候補都會放在這裡。"><Link to="/events" className="btn press">看看活動</Link></EmptyState>;

  return data.map(({ ev, meta, title, entries, orders, owned, offers, released, revoked, transferred, fee }) => {
    const pending = orders.filter((o) => o.state === "pending");
    const refunded = orders.filter((o) => o.state === "refunded");
    if (!pending.length && !refunded.length && !entries.length && !owned.length && !offers.length && !released.length && !revoked.length && !transferred.length && !fee) return null;
    const d = new Date(ev.startTime * 1000);
    return (
      // F4：每場活動一段，持票狀態直接顯示於票面
      <article className="my-event" key={ev.id}>
        <header className="mt-head">
          <h2><Link to={`/e/${ev.id}`}>{title}</Link></h2>
          <p>{d.getMonth() + 1}/{d.getDate()}（{d.toLocaleString("zh-TW", { weekday: "narrow" })}）{d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}{meta?.venue && `・${meta.venue}`}{owned.length > 0 && `・${owned.length} 張`}</p>
        </header>
        {owned.length > 0 && (
          <div className="mt-tickets">
            {owned.map((t) => {
              const zone = ev.zones[t.zone || 0];
              const info = zoneInfo(meta, ev, t.zone || 0);
              return (
                <div key={t.tokenId} className="mt-ticket">
                  <HeldTicket ev={ev} meta={meta} t={t} holder={holder} info={info}
                    ribbon={t.companion ? "陪同" : zone?.accessible ? "無障礙" : info.tier || null} />
                  <div className="mt-actions">
                    {ev.status === "Cancelled" && !t.refunded ? (
                      <TxButton className="btn small press" onClick={() => send((c) => c.refundCancelledTicket(t.tokenId), { success: "退款已記入錢包，可到「錢包」提領" })}>申請退款 {mec(ev.zones[t.zone]?.price ?? ev.price)}</TxButton>
                    ) : !t.used && ev.status === "Drawn" ? (
                      <>
                        <Link className="btn small press" to={`/ticket/${t.tokenId}`}>出示入場碼</Link>
                        <Link className="btn small ghost press" to={`/ticket/${t.tokenId}/manage`}>{owned.length > 1 ? "分票給朋友／釋出" : "釋出／轉讓"}</Link>
                      </>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <ul className="list mt-states">
          {pending.length > 0 && (
            <li className="stack">
              <div className="row between">
                <span>{pending.map((o) => `${zoneInfo(meta, ev, o.zone).name} × ${o.qty}`).join("、")}</span>
                <span className="badge brand">{ev.status === "Cancelled" ? "活動已取消" : "電腦配位中…"}</span>
              </div>
              {ev.status === "Cancelled" && (
                <TxButton className="btn small" onClick={() => send((c) => c.settleBatch(ev.id, 40), { success: "全額退款已記入錢包" })}>申請全額退款 {mec(pending.reduce((sum, o) => sum + ev.zones[o.zone].price * BigInt(o.qty), 0n))}</TxButton>
              )}
            </li>
          )}
          {refunded.length > 0 && (
            <li className="row between">
              <span className="muted">沒搶到的訂單 {refunded.length} 筆</span>
              <span className="badge">已全額退款到錢包</span>
            </li>
          )}
          {entries.map(({ en, queue }) => (
            <EntryRow key={`${en.zone}-${en.position}`} ev={ev} meta={meta} en={en} queue={queue} send={send} atLimit={owned.length >= ev.maxPerPerson} gone={!owned.length && transferred.length > 0} />
          ))}
          {released.map((t) => (
            <li key={t.tokenId} className="row between">
              <div>
                <b>{seatLabel(meta, ev, t)}</b>{" "}
                <span className="badge warn">{ev.status === "Drawn" && chainNow() >= ev.startTime ? "沒有配對成功，請取回後入場" : "已釋出，等待配對"}</span>
              </div>
              {ev.status === "Cancelled" && !t.refunded && (
                <TxButton className="btn small" onClick={() => send((c) => c.refundCancelledTicket(t.tokenId), { success: "退款已記入錢包" })}>申請退款 {mec(ev.zones[t.zone]?.price ?? ev.price)}</TxButton>
              )}
              {ev.status === "Drawn" && <TxButton className="btn small ghost" onClick={() => reclaim(ev, t)}>取回</TxButton>}
            </li>
          ))}
          {transferred.map((x) => (
            <li key={`x${x.tokenId}`} className="row between">
              <span>{x.t ? seatLabel(meta, ev, x.t) : `票號 ${ticketNo(x.tokenId)}`}<br /><span className="small muted">{x.viaPool ? "釋出後由候補者以原價接手" : `已轉給 ${short(x.to)}`}</span></span>
              <span className="badge">已轉讓</span>
            </li>
          ))}
          {revoked.map((r) => (
            <li key={`r${r.tokenId}`} className="stack">
              <div className="row between">
                <span>票號 {ticketNo(r.tokenId)} 已被主辦方取消<br /><span className="small muted">原因：{reasonLabel(r.reasonCode)}，已全額退款</span></span>
                <span className="badge bad">已取消</span>
              </div>
              <AppealBox eventId={ev.id} tokenId={r.tokenId} />
            </li>
          ))}
          {fee > 0n && (
            <li className="row between">
              <span>退票手續費與轉讓抽成 {mec(fee)}<br /><span className="small muted">活動取消，全數退回</span></span>
              <TxButton className="btn small" onClick={() => send((c) => c.refundReturnFee(ev.id, address), { success: "已退回，款項已記入錢包" })}>領回 {mec(fee)}</TxButton>
            </li>
          )}
          {ev.status === "Drawn" && chainNow() < ev.startTime && offers.map((t) => (
            <li key={`o${t.tokenId}`} className="stack">
              <div>朋友想把 <b>{seatLabel(meta, ev, t)}</b> 轉給你，價格 <b>{mec(t.offerPrice)}</b></div>
              <TxButton className="btn small" onClick={() => acceptOffer(ev, t)}>確認並付款 {mec(t.offerPrice)}</TxButton>
            </li>
          ))}
        </ul>
        {ev.status === "Drawn" && owned.some((t) => !t.used) && <RefundHint ev={ev} />}
        {ev.onePerHolder && owned.filter((t) => !t.used && !t.companion).length > 1 && (
          <p className="hint">本場一人只能入場一張，多的請在活動前分給朋友。</p>
        )}
      </article>
    );
  });
}

// T-08：查票碼只供驗真，入場仍使用定時更新的入場碼
function HeldTicket({ ev, meta, t, holder, info, ribbon }) {
  const [flipped, setFlipped] = useState(false);
  // 翻面期間固定用慢速轉場（跟舊版 Ticket 一樣 1.1 秒），不被滑鼠傾斜的 0.12 秒轉場蓋掉
  const [turning, setTurning] = useState(false);
  const turnTimer = useRef(null);
  useEffect(() => () => clearTimeout(turnTimer.current), []);
  const turn = () => {
    setFlipped((v) => !v);
    setTurning(true);
    clearTimeout(turnTimer.current);
    turnTimer.current = setTimeout(() => setTurning(false), 1100);
  };
  const tilt = useTilt(4); // 滑鼠移到票上會傾斜，聚光燈跟著移動；傾斜和翻面合在 .mt-faces 同一個 transform
  const d = new Date(ev.startTime * 1000);
  const poster = posterSrc(meta?.poster_url);
  const no = ticketNo(t.tokenId);
  return (
    <div className="tiltable" {...tilt}>
    <button type="button" className="mt-flip" aria-label={`票券 ${no}，按一下翻面`}
      aria-pressed={flipped} onClick={turn}>
      <span className={`mt-faces${flipped ? " mt-flipped" : ""}${turning ? " mt-turning" : ""}`}>
        <span className="mt-front" aria-hidden={flipped}>
          <span className="mt-art">
            {poster ? <img src={poster} alt="" loading="lazy" /> : <Mascot className="er-mascot" />}
            <span className={`mt-status${t.used ? " mt-used" : ""}`}>{t.used ? "● 已使用" : "● 持票中"}</span>
            <span className="mt-when">
              <span className="mt-date">{d.getMonth() + 1}/{d.getDate()}</span>
              <span>週{d.toLocaleString("zh-TW", { weekday: "narrow" })} {d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}{meta?.venue && `・${meta.venue}`}</span>
            </span>
          </span>
          <span className="mt-stub">
            <strong className="mt-holder">{holder}</strong>
            <span className="mt-fields">
              <span><span className="mt-label">票區</span><strong>{info.name}</strong>{ribbon && <small>{ribbon}</small>}</span>
              <span><span className="mt-label">座號</span><strong>{t.seat ? String(t.seat).padStart(3, "0") : "配位中"}</strong></span>
            </span>
            <span className="mt-no">票號 {no}</span>
          </span>
          <i className="tk-glare" aria-hidden />
        </span>
        <span className="mt-back" aria-hidden={!flipped}>
          <QRCodeSVG value={`${location.origin}/check/${t.tokenId}`} size={144} marginSize={4} bgColor="#ffffff" fgColor="#1a120b" />
          <span><strong>查票碼 {no}</strong><span className="mt-explain">別人可以掃這個碼確認票是真的、原價多少。入場要用會每 30 秒更新的「入場碼」。</span></span>
        </span>
      </span>
    </button>
    </div>
  );
}

function RefundHint({ ev }) {
  const { chainNow } = useApp();
  if (!refundOpen(ev, chainNow())) return null;
  return <p className="hint">開放退票到 {fmtTime(ev.refundUntil)}{ev.refundFeeBps === 0 ? "（全額退款）" : `（扣 ${ev.refundFeeBps / 100}% 手續費）`}</p>;
}

function EntryRow({ ev, meta, en, queue, send, atLimit, gone }) {
  const { act, chainNow } = useApp();
  const started = chainNow() >= ev.startTime;
  const zone = en.zone || 0;
  const p1 = ev.zones[en.pref1]?.price ?? ev.price;
  const p2 = ev.zones[en.pref2]?.price ?? 0n;
  const price = ev.mode === "lottery" ? (p1 > p2 ? p1 : p2) : ev.zones[zone]?.price ?? ev.price;
  const zoneName = ev.mode === "batch" ? `${zoneInfo(meta, ev, zone).name} ` : "";
  const isWinnerSlot = ev.mode === "lottery" && en.assigned !== 255;
  const wonZone = isWinnerSlot && ev.zones.length > 1 ? `（${zoneInfo(meta, ev, en.assigned).name}）` : "";
  let text, badge, actions = null, hint = null, waiting = false;
  if (ev.status === "Cancelled") {
    text = `${zoneName}活動已取消`;
    if (!en.withdrawn && !en.settled) {
      badge = <span className="badge bad">可退款</span>;
      actions = <TxButton className="btn small" onClick={() => send((c) => c.refundCancelled(ev.id, zone, en.position), { success: "全額退款已記入錢包" })}>申請全額退款 {mec(price)}</TxButton>;
    } else badge = <span className="badge">已處理</span>;
  } else if (ev.status !== "Drawn") {
    text = ev.status === "Drawing" || ev.status === "Closed" ? "登記已截止，等待開獎" : "已登記，等待抽選";
    badge = <span className="badge brand">已付款 {mec(price)}</span>;
  } else if (en.withdrawn) {
    text = `${zoneName}已退出，款項已退回`;
    badge = <span className="badge">已退款</span>;
  } else if (en.settled && gone) {
    // 票已經轉給別人（好友轉讓或釋出被接手），不再顯示「已領票」
    text = isWinnerSlot ? `已中籤${wonZone}，票已轉讓` : `${zoneName}候補配到的票已轉讓`;
    badge = <span className="badge">已轉讓</span>;
  } else if (en.settled) {
    text = isWinnerSlot ? `已中籤並領票${wonZone}` : `${zoneName}候補已配到票`;
    badge = <span className="badge ok">完成</span>;
  } else if (isWinnerSlot) {
    text = `恭喜中籤！${wonZone}`;
    badge = <span className="badge ok">中籤</span>;
    actions = (
      <div className="row">
        <TxButton className="btn small" onClick={() => act(KIND.claim, { a: ev.id, b: en.position }, (c) => c.claim(ev.id, en.position), { pending: "領票中…", success: "已領票！" })}>領票</TxButton>
        {(!started || atLimit) && <TxButton className="btn small ghost" onClick={() => act(KIND.leaveQueue, { a: ev.id, b: 0, c: en.position }, (c) => c.leaveQueue(ev.id, 0, en.position), { success: "已放棄，全額退款已記入錢包" })}>放棄並退款 {mec(price)}</TxButton>}
      </div>
    );
    hint = !started ? "請在活動開始前領票或放棄" : atLimit ? "已達上限，可以放棄並全額退款" : "活動已開始，不能放棄";
  } else {
    const rank = waitlistRank(queue, ev, en.position);
    text = <><b>候補第 {rank} 位・{zoneInfo(meta, ev, zone).name}</b><span className="small muted">有人釋出票時，依順序以原價配給你，配到會通知。</span></>;
    badge = <span className="badge warn mt-waiting-badge">候補中</span>;
    waiting = true;
    actions = <TxButton className="btn small ghost" onClick={() => act(KIND.leaveQueue, { a: ev.id, b: zone, c: en.position }, (c) => c.leaveQueue(ev.id, zone, en.position), { success: "已退出候補，全額退款已記入錢包" })}>退出候補並退款 {mec(price)}</TxButton>;
  }
  return (
    <li className={waiting ? "mt-waiting" : "stack"}>
      <div className="row between"><span>{text}</span>{badge}</div>
      {waiting ? <div className="mt-waiting-action">{actions}</div> : actions}
      {hint && <span className="small muted">{hint}</span>}
    </li>
  );
}
