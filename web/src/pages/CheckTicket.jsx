// 票券真偽查詢（公開）＋轉讓連結的落地頁
// 對應「臉書讓票社團假票詐騙」：任何人不用登入就能用票號查這張票是否存在、屬於哪場哪區、原價多少、目前能不能入場。
// 朋友把票轉給你時，會傳這個頁面的連結；你用自己的帳號打開，就能在這裡確認並付款（錢與票在同一筆交易交換）。
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ShieldCheck, ShieldAlert } from "lucide-react";
import { useApp, useLoad } from "../lib/app";
import { getEventMeta, requestPass } from "../lib/api";
import { fmtTime, loadEvent, mec, seatLabel, short, zoneInfo } from "../lib/chain";
import { explainError } from "../lib/errors";
import { Loading } from "../components/ui";

const ZERO = "0x0000000000000000000000000000000000000000";

export default function CheckTicket() {
  const { tokenId } = useParams();
  const nav = useNavigate();
  const [input, setInput] = useState(tokenId || "");
  return (
    <div className="page mid">
      <h1 className="page-title">票券查詢</h1>
      <p className="muted page-lead">不用登入。輸入票號，查這張票是不是真的、屬於哪一場、原價多少、現在能不能入場。</p>
      <form className="check-form" onSubmit={(e) => { e.preventDefault(); if (/^\d+$/.test(input.trim())) nav(`/check/${input.trim()}`); }}>
        <input inputMode="numeric" value={input} onChange={(e) => setInput(e.target.value)} placeholder="票號，例如 12" aria-label="票號" />
        <button className="btn">查詢</button>
      </form>
      <div className={tokenId ? "check-cols" : ""}>
      {tokenId && <div><Result key={tokenId} tokenId={tokenId} /></div>}
      <div className="rules-block">
        <h2>買賣票券前請注意</h2>
        <ul className="small rules">
          <li>FairTicket 的票<b>只能以原價以下轉讓</b>，而且只能在平台上完成：賣家送出轉讓，你在這頁確認付款，<b>付款和過戶在同一筆交易完成</b>，不會付了錢拿不到票。</li>
          <li>任何要你「先匯款、再轉票」或「私下加價」的人，都不是 FairTicket 的正常流程，請不要匯款。</li>
          <li>入場碼每 30 秒更新，截圖或轉傳的入場碼無法入場。</li>
          <li>以超過票面金額轉售藝文票券，依《文化創意產業發展法》可處票面金額 10～50 倍罰鍰。</li>
        </ul>
      </div>
      </div>
    </div>
  );
}

function Result({ tokenId }) {
  const { contract, address, signer, send, notify, chainNow } = useApp();
  const [busy, setBusy] = useState(false);
  const { data, error, loading } = useLoad(async () => {
    if (!/^\d+$/.test(tokenId)) return { notFound: true };
    const t = await contract.tickets(tokenId);
    if (Number(t.eventId) === 0) return { notFound: true };
    const eventId = Number(t.eventId);
    const [ev, meta, owner, offer] = await Promise.all([
      loadEvent(contract, eventId), getEventMeta(eventId), contract.ownerOf(tokenId).catch(() => ZERO), contract.friendOffers(tokenId),
    ]);
    const ticket = { zone: Number(t.zone), seat: Number(t.seat) };
    return { t, ev, meta, owner, offer, ticket };
  }, [tokenId, address]);

  if (loading && !data) return <Loading text="查詢中…" />;
  if (error) return <div className="notice bad">查詢失敗，請確認網路後再試。</div>;
  if (data.notFound) {
    return (
      <div className="check-result bad">
        <ShieldAlert size={28} aria-hidden />
        <div>
          <b>查無票號 #{tokenId}</b>
          <p className="small">這張票不存在。如果有人用這個票號賣票給你，很可能是假票，請不要匯款。</p>
        </div>
      </div>
    );
  }

  const { t, ev, meta, owner, offer, ticket } = data;
  const face = ev.zones[ticket.zone]?.price ?? ev.price;
  const zone = zoneInfo(meta, ev, ticket.zone);
  let state;
  if (ev.status === "Cancelled") state = { tone: "bad", label: "活動已取消", text: "持票人可以申請全額退款，這張票不能再使用。" };
  else if (t.refunded) state = { tone: "bad", label: "已退款", text: "這張票已退款，不能入場。" };
  else if (t.used) state = { tone: "bad", label: "已入場使用", text: "這張票已經核銷過，不能再入場。" };
  else if (t.inPool) state = { tone: "warn", label: "已釋出，等待配對", text: "持票人已把票釋出到候補池，系統會以原價配給候補的下一位。" };
  else state = { tone: "ok", label: "有效票券", text: "這張票目前有效，持票人可以入場。" };

  // 活動開始或取消後轉讓不能再接受（合約會拒絕），不顯示
  const hasOffer = offer.to !== ZERO && ev.status === "Drawn" && chainNow() < ev.startTime;
  const offerToMe = hasOffer && address && offer.to.toLowerCase() === address.toLowerCase();
  const mine = address && owner.toLowerCase() === address.toLowerCase();

  async function accept() {
    setBusy(true);
    try {
      const p = await requestPass(signer, ev.id);
      await send((c) => c.acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.pass, { value: offer.price }), { pending: "接收票券中…", success: "已收到票券！到「我的票券」查看" });
    } catch (e) {
      notify("error", explainError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className={`check-result ${state.tone}`}>
        {state.tone === "ok" ? <ShieldCheck size={28} aria-hidden /> : <ShieldAlert size={28} aria-hidden />}
        <div>
          <b>{state.label}</b>
          <p className="small">{state.text}</p>
        </div>
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 4 }}>{meta?.title || `活動 #${ev.id}`}</h2>
        <p className="event-meta">{meta?.venue && <span>{meta.venue}</span>}<span>{fmtTime(ev.startTime)} 開始</span></p>
        <ul className="list small">
          <li className="row between"><span>票號</span><b>#{tokenId}</b></li>
          <li className="row between"><span>票區／座位</span><b><span className="zone-swatch inline" style={{ background: zone.color }} aria-hidden /> {seatLabel(meta, ev, ticket)}</b></li>
          <li className="row between"><span>原價（轉讓上限）</span><b>{mec(face)}</b></li>
          <li className="row between"><span>持票人錢包</span><code>{t.inPool ? "候補池" : short(owner)}</code></li>
          {meta?.zones?.[ticket.zone]?.obstructed && <li className="row between"><span>視線</span><span className="badge warn">部分受限</span></li>}
        </ul>
      </div>

      {hasOffer && !t.used && (
        <div className="card">
          <h2>轉讓中</h2>
          <p className="small">持票人正以 <b>{mec(offer.price)}</b> 轉讓這張票給 <code>{short(offer.to)}</code>。</p>
          {offerToMe ? (
            <>
              <p className="small">這是轉給你的票。確認後付款，票會立刻轉到你的錢包；你也需要有完成認證的 ME ID。</p>
              <button className="btn block" disabled={busy} onClick={accept}>{busy ? "處理中…" : `確認並付款 ${mec(offer.price)}`}</button>
            </>
          ) : address ? (
            <p className="hint">這筆轉讓不是給你目前的帳號（{short(address)}）。請切換到收票的錢包，或請朋友把轉讓對象改成你的地址。</p>
          ) : (
            <p className="hint">如果這是轉給你的票，請先在右上角選擇帳號（收票的錢包）。</p>
          )}
        </div>
      )}
      {mine && !t.used && !t.inPool && <p className="center small"><Link to={`/ticket/${tokenId}/manage`}>這是你的票：釋出或轉讓</Link></p>}
    </>
  );
}
