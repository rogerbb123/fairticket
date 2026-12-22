import { isId } from "../lib/ids";
// F6 釋出到候補池／轉給朋友（分票）（TR-3、TR-4、TR-6）
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { isAddress, parseEther } from "ethers";
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad, useNow } from "../lib/app";
import { KIND } from "../lib/relay";
import { getEventMeta } from "../lib/api";
import { fmtTime, loadEvent, loadQueue, mec, refundOpen, seatLabel, ticketNo } from "../lib/chain";
import { TxButton, CopyButton, ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function ManageTicket() {
  return (
    <div className="page narrow manage-ticket-page">
      <NeedAccount>
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { tokenId } = useParams();
  const { contract, address, send, act, notify } = useApp();
  const nav = useNavigate();
  const now = useNow();
  const [friend, setFriend] = useState("");
  const [price, setPrice] = useState("");

  const { data, error, loading } = useLoad(async () => {
    if (!isId(tokenId)) return null;
    const t = await contract.tickets(tokenId);
    if (Number(t.eventId) === 0) return null;
    const ev = await loadEvent(contract, Number(t.eventId));
    if (!ev) return null;
    const [owner, offer, meta, left, bought] = await Promise.all([
      contract.ownerOf(tokenId), contract.friendOffers(tokenId), getEventMeta(ev.id),
      contract.transfersLeft(ev.id, t.holder), contract.bought(ev.id, t.holder),
    ]);
    const ticket = { zone: Number(t.zone), seat: Number(t.seat), companion: t.companion };
    // C-19：這個票區還在等票的候補人數（抽選只有票區 0 一份名單）
    const queue = await loadQueue(contract, ev.id, ev.mode === "lottery" ? 0 : ticket.zone);
    const waiting = queue.slice(queue.head ?? 0).filter((e) => !e.withdrawn && !e.settled && e.assigned === 255).length;
    return { ev, owner, offer, meta, title: meta?.title, ticket, transfersLeft: Number(left), bought: Number(bought), waiting };
  }, [tokenId]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="notice">找不到這張票</div>;
  const { ev, owner, offer, meta, title, ticket, transfersLeft, bought, waiting } = data;
  if (owner.toLowerCase() !== address.toLowerCase()) return <div className="notice bad">這張票不在你的錢包裡。</div>;
  // 活動開始後（或取消後）合約一律拒絕釋出、轉讓、退票，不要讓人按了才失敗
  if (ev.status !== "Drawn" || now >= ev.startTime) {
    return (
      <>
        <h1>釋出或轉讓</h1>
        <div className="notice">{ev.status === "Cancelled" ? "活動已取消，請到「我的票券」申請退款。" : "活動已開始，票券不能再釋出、轉讓或退票。"}</div>
        <p className="center small"><Link to="/me">← 回到我的票券</Link></p>
      </>
    );
  }

  const face = ev.zones[ticket.zone]?.price ?? ev.price; // 這張票所屬票區的原價
  const royalty = (face * BigInt(ev.royaltyBps)) / 10000n;
  const back = face - royalty;
  const splits = Math.max(0, bought - 1);
  const canReturn = refundOpen(ev, now);
  const returnFee = (face * BigInt(ev.refundFeeBps)) / 10000n;
  // 搶購還在開賣、這個票區也還沒售完：釋出的票會給下一筆成交的訂單，不需要候補
  const zone = ev.zones[ticket.zone];
  const selling = ev.mode === "batch" && now < ev.regEnd && zone && zone.issued < zone.supply;

  async function returnTicket() {
    if (!window.confirm(`確定退票？會退回 ${mec(face - returnFee)} 到你的錢包，這張票會配給下一位候補者，無法復原。`)) return;
    const rc = await act(KIND.returnTicket, { a: tokenId }, (c) => c.returnTicket(tokenId), { pending: "退票中…", success: "已退票，款項已記入錢包" });
    if (rc) nav("/me");
  }

  async function release() {
    const rc = await act(KIND.release, { a: tokenId }, (c) => c.releaseToPool(tokenId), { pending: "釋出中…", success: "已釋出。有人候補時會立刻以原價配給第 1 位、款項記入你的錢包；沒人候補就留在候補池等人接手" });
    if (rc) nav("/me");
  }

  async function offerFriend() {
    if (!isAddress(friend)) return notify("error", "請輸入正確的錢包地址");
    if (friend.toLowerCase() === address.toLowerCase()) return notify("error", "不能轉給自己，請輸入朋友的錢包地址");
    let wei;
    try {
      wei = price === "" ? face : parseEther(price);
    } catch {
      return notify("error", "金額格式不正確");
    }
    if (wei % 10n ** 10n) return notify("error", "金額最多到小數第 8 位"); // ME Network 付款金額的最小單位
    if (wei > face) return notify("error", `轉讓價格不能高於原價 ${mec(face)}`);
    await act(KIND.offer, { a: tokenId, to: friend, c: wei }, (c) => c.offerToFriend(tokenId, friend, wei), { pending: "送出轉讓中…", success: "已送出，把轉讓連結傳給朋友" });
  }

  return (
    <>
      <h1>釋出或轉讓</h1>
      <p className="muted">{title} · {seatLabel(meta, ev, ticket)} · 票號 {ticketNo(tokenId)}</p>

      {canReturn && (
        <div className="card">
          <h2>退票</h2>
          <p>主辦方開放退票到 {fmtTime(ev.refundUntil)}。退票{ev.refundFeeBps === 0 ? "全額退款" : `扣 ${ev.refundFeeBps / 100}% 手續費`}。</p>
          <TxButton className="btn block" onClick={returnTicket}>退票，拿回 {mec(face - returnFee)}</TxButton>
        </div>
      )}

      <div className="buy-ticket release-ticket">
        <div className="sale-banner">
          <h2>釋出到候補池</h2>
          {waiting === 0 && !selling && <div className="notice" style={{ marginBottom: 10 }}>目前沒有人候補，有人接手才會入帳，之前可隨時取回。</div>}
        </div>
        <div className="stats" style={{ marginBottom: 12 }}>
          <div className="stat"><div className="k">原價</div><div className="v">{mec(face)}</div></div>
          <div className="stat"><div className="k">主辦方抽成 {ev.royaltyBps / 100}%</div><div className="v">{mec(royalty)}</div></div>
          <div className="stat"><div className="k">你可拿回</div><div className="v">{mec(back)}</div></div>
        </div>
        <TxButton className="btn buy-btn block" onClick={release}>釋出到候補池，拿回 {mec(back)}</TxButton>
      </div>

      <div className="card friend-transfer">
        <h2>{splits > 0 ? "分票／轉給朋友" : "轉給朋友"}</h2>
        {ev.zones[ticket.zone]?.accessible ? (
          <div className="notice">無障礙席不能指定轉讓，可以釋出到候補池。</div>
        ) : transfersLeft <= 0 ? (
          <div className="notice">{ev.transferLimit === 0 && splits === 0
            ? "本場不開放指定轉讓，可以釋出到候補池。"
            : "轉讓次數已用完，可以釋出到候補池。"}</div>
        ) : offer.to !== "0x0000000000000000000000000000000000000000" ? (
          <>
            <div className="notice">已向 <code>{offer.to}</code> 提出轉讓，價格 {mec(offer.price)}，等待對方確認。</div>
            <ShareLink tokenId={tokenId} />
            <TxButton className="btn ghost block" style={{ marginTop: 10 }} onClick={() => act(KIND.cancelOffer, { a: tokenId }, (c) => c.cancelFriendOffer(tokenId), { success: "已取消轉讓" })}>取消轉讓</TxButton>
          </>
        ) : (
          <>
            <p className="small">
              還可以轉讓 <b>{transfersLeft}</b> 次。
            </p>
            <div className="field">
              <label htmlFor="friend">朋友的錢包地址</label>
              <input id="friend" value={friend} onChange={(e) => setFriend(e.target.value.trim())} placeholder="0x…" />
            </div>
            <div className="field">
              <label htmlFor="price">轉讓價格（MEC，留空即原價）</label>
              <input id="price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder={mec(face).replace(" MEC", "")} />
              <div className="hint">上限 {mec(face)}，填 0 即送給朋友</div>
            </div>
            <TxButton className="btn transfer-submit block" onClick={offerFriend}>送出轉讓 {price === "" ? mec(face) : `${price} MEC`}</TxButton>
          </>
        )}
      </div>
      <p className="center small"><Link to="/me">← 回到我的票券</Link></p>
    </>
  );
}

/** 轉讓連結：朋友打開後在票券查詢頁確認付款，不必私下匯款 */
function ShareLink({ tokenId }) {
  const url = `${window.location.origin}/check/${tokenId}`;
  return (
    <div className="share-link">
      <QRCodeSVG value={url} size={120} marginSize={1} />
      <div style={{ minWidth: 0 }}>
        <b className="small">把這個連結傳給朋友</b>
        <p className="hint" style={{ marginTop: 2 }}>請勿私下匯款。</p>
        <code className="small">{url}</code>
        <div><CopyButton text={url} label="複製連結" style={{ marginTop: 6 }} /></div>
      </div>
    </div>
  );
}
