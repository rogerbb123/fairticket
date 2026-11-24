// F6 釋出到候補池／轉給朋友（分票）（TR-3、TR-4、TR-6）
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { isAddress, parseEther } from "ethers";
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad, useNow } from "../lib/app";
import { KIND } from "../lib/relay";
import { getEventMeta } from "../lib/api";
import { fmtTime, loadEvent, loadQueue, mec, refundOpen, seatLabel } from "../lib/chain";
import { ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function ManageTicket() {
  return (
    <div className="page narrow">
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
    const t = await contract.tickets(tokenId);
    const ev = await loadEvent(contract, Number(t.eventId));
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
    const rc = await act(KIND.release, { a: tokenId }, (c) => c.releaseToPool(tokenId), { pending: "釋出中…", success: "已釋出！配對成功後款項會記入你的錢包" });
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
      <p className="muted">{title} · {seatLabel(meta, ev, ticket)} · 票券 #{tokenId}</p>

      {canReturn && (
        <div className="card">
          <h2>退票</h2>
          <p>主辦方開放退票到 {fmtTime(ev.refundUntil)}。退票{ev.refundFeeBps === 0 ? "全額退款" : `扣 ${ev.refundFeeBps / 100}% 手續費`}，款項由合約代管的票款直接退回，不經過主辦方。</p>
          <button className="btn block" onClick={returnTicket}>退票，拿回 {mec(face - returnFee)}</button>
        </div>
      )}

      <div className="card">
        <h2>釋出到候補池</h2>
        <p>系統會以原價把票配給候補名單的下一位，你不能指定買家。</p>
        <div className="stats" style={{ marginBottom: 12 }}>
          <div className="stat"><div className="k">原價</div><div className="v">{mec(face)}</div></div>
          <div className="stat"><div className="k">主辦方抽成 {ev.royaltyBps / 100}%</div><div className="v">{mec(royalty)}</div></div>
          <div className="stat"><div className="k">你可拿回</div><div className="v">{mec(back)}</div></div>
        </div>
        {waiting === 0 && !selling && <div className="notice" style={{ marginBottom: 10 }}>目前沒有人候補。釋出後要等到有人接手才會收到款項，等待期間可以隨時取回。</div>}
        <button className="btn block" onClick={release}>釋出到候補池，拿回 {mec(back)}</button>
        <p className="hint">
          {ev.mode === "batch"
            ? "還在販售中時，下一筆成交的訂單會優先拿到你的票；售完後則配給候補名單的下一位。配對成功前款項不會入帳。"
            : "候補名單沒人時，票會留在池中，下一位加入候補的人會立即配到。配對成功前款項不會入帳。"}
          {ev.royaltyBps > 0 && " 抽成先由合約代管，活動取消時會退回給你。"}
        </p>
      </div>

      <div className="card">
        <h2>{splits > 0 ? "分票／轉給朋友" : "轉給朋友"}</h2>
        {ev.zones[ticket.zone]?.accessible ? (
          <div className="notice">無障礙席不能指定轉讓（避免被轉賣）。不能去的話，可以釋出到候補池或在退票期內退票，票會配給同樣有無障礙資格的人。</div>
        ) : transfersLeft <= 0 ? (
          <div className="notice">{ev.transferLimit === 0 && splits === 0
            ? "這場活動主辦方沒有開放指定轉讓（防止私下轉賣）。不能去的話，請用「釋出到候補池」，系統會以原價配給候補的下一位。"
            : "你這場活動的轉讓次數已經用完了，可以改用「釋出到候補池」。"}</div>
        ) : offer.to !== "0x0000000000000000000000000000000000000000" ? (
          <>
            <div className="notice">已向 <code>{offer.to}</code> 提出轉讓，價格 {mec(offer.price)}，等待對方確認。</div>
            <ShareLink tokenId={tokenId} />
            <button className="btn ghost block" style={{ marginTop: 10 }} onClick={() => act(KIND.cancelOffer, { a: tokenId }, (c) => c.cancelFriendOffer(tokenId), { success: "已取消轉讓" })}>取消轉讓</button>
          </>
        ) : (
          <>
            <p className="small">
              你還可以轉讓 <b>{transfersLeft}</b> 次（主辦方開放每人 {ev.transferLimit} 次{splits > 0 ? `，加上買 ${bought} 張可分票 ${splits} 次` : ""}）。
              價格不能高於原價，朋友也必須有完成認證的 ME ID。
              {ev.onePerHolder && " 本場一人只能入場一張，多買的票請分給要一起去的朋友。"}
            </p>
            <div className="field">
              <label htmlFor="friend">朋友的錢包地址</label>
              <div className="hint" style={{ marginTop: 0, marginBottom: 4 }}>請朋友打開 FairTicket 的「錢包」頁，把「收票地址」傳給你。</div>
              <input id="friend" value={friend} onChange={(e) => setFriend(e.target.value.trim())} placeholder="0x…" />
            </div>
            <div className="field">
              <label htmlFor="price">轉讓價格（MEC，留空即原價）</label>
              <input id="price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder={mec(face).replace(" MEC", "")} />
              <div className="hint">上限 {mec(face)}，填 0 即送給朋友</div>
            </div>
            <button className="btn ghost block" onClick={offerFriend}>送出轉讓</button>
          </>
        )}
      </div>
      <p className="center small"><Link to="/me">← 回到我的票券</Link></p>
    </>
  );
}

/** 轉讓連結：朋友打開後在票券查詢頁確認付款，不必私下匯款 */
function ShareLink({ tokenId }) {
  const { notify } = useApp();
  const url = `${window.location.origin}/check/${tokenId}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      notify("success", "已複製轉讓連結");
    } catch {
      notify("error", "無法複製，請手動選取連結");
    }
  }
  return (
    <div className="share-link">
      <QRCodeSVG value={url} size={120} marginSize={1} />
      <div style={{ minWidth: 0 }}>
        <b className="small">把這個連結傳給朋友</b>
        <p className="hint" style={{ marginTop: 2 }}>朋友打開後用自己的帳號確認付款，錢和票同時交換。不要用私下匯款的方式交易。</p>
        <code className="small">{url}</code>
        <div><button type="button" className="btn small ghost" style={{ marginTop: 6 }} onClick={copy}>複製連結</button></div>
      </div>
    </div>
  );
}
