import { isId, parseTicketId } from "../lib/ids";
// 票券真偽查詢（公開）＋轉讓連結的落地頁
// 對應「臉書讓票社團假票詐騙」：任何人不用登入就能用票號查這張票是否存在、屬於哪場哪區、原價多少、目前能不能入場。
// 朋友把票轉給你時，會傳這個頁面的連結；你用自己的帳號打開，就能在這裡確認並付款（錢與票在同一筆交易交換）。
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ShieldCheck, ShieldAlert } from "lucide-react";
import { useApp, useLoad } from "../lib/app";
import { getEventMeta, requestPass } from "../lib/api";
import { fmtTime, loadEvent, mec, seatLabel, short, ticketNo, zoneInfo } from "../lib/chain";
import { explainError } from "../lib/errors";
import { posterSrc } from "../data/photos";
import { Loading } from "../components/ui";

const ZERO = "0x0000000000000000000000000000000000000000";

export default function CheckTicket() {
  const { tokenId } = useParams();
  const nav = useNavigate();
  const [inputError, setInputError] = useState("");
  const [input, setInput] = useState(tokenId || "");
  return (
    <div className="page mid check-page">
      <h1 className="page-title">票券查詢</h1>
      <form className="check-form" onSubmit={(e) => { e.preventDefault(); // 接受完整票號格式，避免把錯誤輸入誤認成另一張票
        const id = parseTicketId(input);
        if (!id) { setInputError("請輸入票號，例如 No.000012"); return; }
        setInputError(""); nav(`/check/${id}`); }}>
        <input inputMode="numeric" value={input} onChange={(e) => setInput(e.target.value)} placeholder="票號，例如 No.000012" aria-label="票號" />
        <button className="btn">查詢</button>
      </form>
      {inputError && <p className="hint" role="alert">{inputError}</p>}
      {/* 查詢結果整排寬（電腦版是橫票：左海報、右票根），注意事項放在下面，不再左右高低差 */}
      <div>
      {tokenId && <div><Result key={tokenId} tokenId={tokenId} /></div>}
      <div className="rules-block">
        <h2>買賣票券前請注意</h2>
        <ul className="small rules">
          <li>票<b>只能原價</b>在平台上轉讓，付款與過戶同時完成。</li>
          <li>要你「先匯款再轉票」或加價的，請不要匯款。</li>
          <li>截圖的入場碼無法入場。</li>
        </ul>
      </div>
      </div>
    </div>
  );
}

function Result({ tokenId }) {
  const { contract, address, signer, send, notify, chainNow, cfg } = useApp();
  const [busy, setBusy] = useState(false);
  const { data, error, loading } = useLoad(async () => {
    if (!isId(tokenId)) return { invalid: true };
    const t = await contract.tickets(tokenId);
    if (Number(t.eventId) === 0) return { notFound: true };
    const eventId = Number(t.eventId);
    const [ev, meta, owner, offer] = await Promise.all([
      loadEvent(contract, eventId), getEventMeta(eventId), contract.ownerOf(tokenId).catch(() => ZERO), contract.friendOffers(tokenId),
    ]);
    const ticket = { zone: Number(t.zone), seat: Number(t.seat) };
    return { t, ev, meta, owner, offer, ticket };
  }, [tokenId, address]);

  if (loading && !data) return <Loading text="查詢中…" shape="check" />;
  if (error) return <div className="check-result bad"><ShieldAlert size={28} aria-hidden /><div>查詢失敗，請確認網路後再試。</div></div>;
  if (data.invalid) return <div className="notice bad">票號格式不正確</div>;
  if (data.notFound) {
    return (
      <div className="check-result bad">
        <ShieldAlert size={28} aria-hidden />
        <div>
          <b>查無票號 {ticketNo(tokenId)}</b>
          <p className="small">可能是假票，請不要匯款。</p>
        </div>
      </div>
    );
  }

  const { t, ev, meta, owner, offer, ticket } = data;
  const face = ev.zones[ticket.zone]?.price ?? ev.price;
  const zone = zoneInfo(meta, ev, ticket.zone);
  let state;
  if (ev.status === "Cancelled") state = { tone: "bad", label: "活動已取消" };
  else if (t.refunded) state = { tone: "bad", label: "已退款" };
  else if (t.used) state = { tone: "bad", label: "已入場使用" };
  else if (t.inPool) state = { tone: "warn", label: "已釋出，等待配對" };
  else state = { tone: "ok", label: "有效票券" };

  // 活動開始或取消後轉讓不能再接受（合約會拒絕），不顯示
  const hasOffer = offer.to !== ZERO && ev.status === "Drawn" && chainNow() < ev.startTime;
  const offerToMe = hasOffer && address && offer.to.toLowerCase() === address.toLowerCase();
  const mine = address && owner.toLowerCase() === address.toLowerCase();

  async function accept() {
    setBusy(true);
    try {
      const p = await requestPass(signer, ev.id, { config: cfg });
      await send((c) => c.acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.pass, { value: offer.price }), { pending: "接收票券中…", success: "已收到票券！到「我的票券」查看" });
    } catch (e) {
      notify("error", explainError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className={state.tone === "ok" ? "epass check-ticket" : "check-details"}>
        {state.tone !== "ok" && (
          <div className={`check-result ${state.tone}`}>
            <ShieldAlert size={28} aria-hidden />
            <div><b>{state.label}</b></div>
          </div>
        )}
        <div className={state.tone === "ok" ? "pass-poster" : "check-heading"}>
          {state.tone === "ok" && meta?.poster_url && <img src={posterSrc(meta.poster_url)} alt="" />}
          <div className={state.tone === "ok" ? "pass-title" : ""}>
            <h2>{meta?.title || `活動 #${ev.id}`}</h2>
            <p>{fmtTime(ev.startTime)} 開始{meta?.venue && `・${meta.venue}`}</p>
          </div>
        </div>
        <div className={state.tone === "ok" ? "pass-stub check-stub" : "card check-card"}>
          {state.tone === "ok" && <div className="check-valid"><ShieldCheck size={28} aria-hidden /><b>{state.label}</b></div>}
        <ul className="list small">
          <li className="row between"><span>票號</span><b>{ticketNo(tokenId)}</b></li>
          <li className="row between"><span>票區／座位</span><b><span className="zone-swatch inline" style={{ background: zone.color }} aria-hidden /> {seatLabel(meta, ev, ticket)}</b></li>
          <li className="row between"><span>原價（轉讓上限）</span><b>{mec(face)}</b></li>
          <li className="row between"><span>持票人錢包</span><code>{t.inPool ? "候補池" : short(owner)}</code></li>
          {meta?.zones?.[ticket.zone]?.obstructed && <li className="row between"><span>視線</span><span className="badge warn">部分受限</span></li>}
        </ul>
        </div>
      </div>

      {hasOffer && !t.used && (
        <div className="card">
          <h2>轉讓中</h2>
          <p className="small">持票人正以 <b>{mec(offer.price)}</b> 轉讓這張票給 <code>{short(offer.to)}</code>。</p>
          {offerToMe ? (
            <>
              <button className="btn block" disabled={busy} onClick={accept}>{busy ? "處理中…" : `確認並付款 ${mec(offer.price)}`}</button>
            </>
          ) : address ? (
            <p className="hint">不是轉給目前的帳號（{short(address)}），請切換帳號。</p>
          ) : (
            <p className="hint">請先在右上角選擇帳號。</p>
          )}
        </div>
      )}
      {mine && !t.used && !t.inPool && <p className="center small"><Link to={`/ticket/${tokenId}/manage`}>這是你的票：釋出或轉讓</Link></p>}
    </>
  );
}
