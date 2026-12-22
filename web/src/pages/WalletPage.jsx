// F7 錢包：餘額、待提領、紀錄（AD-2：先記帳、後提領）
import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad } from "../lib/app";
import { KIND } from "../lib/relay";
import { listEventMeta } from "../lib/api";
import { fmtTime, loadEvent, mec, queryLogs, ticketNo, zoneLabel } from "../lib/chain";
import { TxButton, CopyButton, ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function WalletPage() {
  return (
    <div className="page mid">
      <h1 className="page-title">錢包</h1>
      <NeedAccount>
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { contract, provider, address, act, cfg } = useApp();
  const { data, error, loading } = useLoad(async () => {
    const [balance, credits] = await Promise.all([provider.getBalance(address), contract.credits(address)]);
    const history = await loadHistory(contract, provider, cfg, address);
    return { balance, credits, history };
  }, [address]);

  if (loading && !data) return <Loading shape="wallet" />;
  if (error) return <ErrorBox error={error} />;

  return (
    <>
      <div className="wallet-ticket">
        {/* 餘額顯示到 8 位小數：測試網的最小單位就是 0.00000001 MEC，等於完整顯示 */}
        {/* 大數字放錢包餘額（使用者最在意「我有多少錢」）；待提領放在右邊票根，有款項時旁邊才出現提領按鈕 */}
        <div className="wallet-main">
          <div className="wallet-k">錢包餘額</div>
          <div className="wallet-v">{mec((data.balance / 10n ** 10n) * 10n ** 10n)}</div>
        </div>
        <dl className="wallet-stub">
          <div>
            <dt>待提領</dt>
            <dd className="wallet-pending">
              <span>{mec(data.credits)}</span>
              {data.credits > 0n && (
                <TxButton className="btn small wallet-withdraw" pending="提領中…"
                  onClick={() => act(KIND.withdraw, {}, (c) => c.withdraw(), { pending: "提領中…", success: "已提領到你的錢包" })}>
                  提領到錢包
                </TxButton>
              )}
            </dd>
          </div>
          <div><dt>網路</dt><dd>{cfg.chainId === 31337 ? "本機測試鏈" : "ME Network 測試網"}</dd></div>
          <div><dt>地址</dt><dd><code title={address}>{`${address.slice(0, 10)}…${address.slice(-8)}`}</code></dd></div>{/* 票根放得下前 10、後 8 碼；完整地址在下方「收票地址」 */}
        </dl>
      </div>
      {/* 收票地址：橫向一排（QR、說明與地址、複製），紀錄在下面佔滿整排，不會左右高低差 */}
      <div className="card wallet-card wallet-recv">
        <div className="wallet-qr"><QRCodeSVG value={address} size={88} marginSize={1} /></div>
        <div className="wallet-recv-text">
          <h2>收票地址</h2>
          <p className="small">朋友轉票給你時，把這個地址給他。</p>
          <code className="small">{address}</code>
        </div>
        <CopyButton text={address} label="複製地址" />
      </div>
      <History history={data.history} />
    </>
  );
}

const PAGE = 10; // 紀錄一次顯示幾筆，按「顯示更多」再多一頁

function History({ history }) {
  const [shown, setShown] = useState(PAGE);
  const rest = history.length - shown;
  return (
      <div className="card wallet-card wallet-history">
        <h2>紀錄</h2>
        {!history.length && <p className="muted small">尚無紀錄</p>}
        <ul className="wh-list">
          {history.slice(0, shown).map((h, i) => (
            <li key={i} className="wh-item">
              <span className={`wh-tag ${h.kind}`}>{h.tag}</span>
              <span className="wh-text"><b>{h.title}</b><small>{[h.detail, h.time && fmtTime(h.time)].filter(Boolean).join("・")}</small></span>
              <b className={`wh-amt ${h.kind}`}>{h.sign}{mec(h.amount)}</b>
            </li>
          ))}
        </ul>
        {rest > 0 && <button type="button" className="btn ghost block wh-more" onClick={() => setShown((n) => n + PAGE)}>顯示更多（還有 {rest} 筆）</button>}
        {history.length > 0 && <p className="small muted wh-note">購票直接從錢包付款；退款與轉讓收入先記入「待提領」，按提領才轉進錢包。</p>}
      </div>
  );
}

/**
 * 錢包紀錄：從鏈上事件組出「錢從哪裡來、到哪裡去」。
 * 付款（out）：分批搶購下單、抽選登記、加入候補、向朋友買轉讓票——直接從錢包付。
 * 記入待提領（in）：退款、轉讓給朋友的收入、釋出給候補後被接手的收入、主辦方票款結算——要按提領才進錢包。
 * 金額用目前的票區價格計算：合約規定開賣後不能改價（EV-6 `updateEventParams`）、抽成只在建立活動時設定，
 * 所以就是當時實際付的金額；轉讓給朋友的價格直接取自事件。轉讓收入已扣主辦方抽成。
 */
async function loadHistory(contract, provider, cfg, address) {
  const from = cfg.deployBlock || 0;
  const me = address.toLowerCase();
  const q = (f) => queryLogs(contract, f, from);
  const [refunds, withdrawals, ordered, registered, joined, transfers, released, poolOut, settled, metas] = await Promise.all([
    q(contract.filters.Refunded(null, address)),
    q(contract.filters.Withdrawn(address)),
    q(contract.filters.Ordered(null, null, address)),
    q(contract.filters.Registered(null, null, null, address)),
    q(contract.filters.QueueJoined(null, null, null, null, address)),
    q(contract.filters.TicketTransferred()),
    q(contract.filters.TicketReleased()),
    q(contract.filters.Transfer(cfg.contract)), // 票從候補池（合約）轉出：被接手或被取回
    q(contract.filters.RevenueSettled(null, address)),
    listEventMeta().catch(() => []),
  ]);
  const sold = transfers.filter((l) => l.args.from.toLowerCase() === me && l.args.price > 0n);
  const bought = transfers.filter((l) => l.args.to.toLowerCase() === me && l.args.price > 0n);
  const after = (a, b) => a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.index > b.index);
  // 我釋出的票：之後第一次從池子轉出給別人 = 被候補（或搶購訂單）以原價接手；轉回給我 = 自己取回，不算收入
  const poolSold = released.filter((l) => l.args.seller.toLowerCase() === me).flatMap((r) => {
    const out = poolOut.find((t) => t.args.tokenId === r.args.tokenId && after(t, r));
    return out && out.args.to.toLowerCase() !== me ? [{ release: r, out }] : [];
  });

  const ids = new Set([...refunds, ...ordered, ...registered, ...joined, ...sold, ...bought, ...settled, ...poolSold.map((x) => x.release)].map((l) => Number(l.args.eventId)));
  const evs = Object.fromEntries(await Promise.all([...ids].map(async (id) => [id, await loadEvent(contract, id)])));
  const metaOf = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
  const title = (id) => metaOf[id]?.title || `活動 #${id}`;
  const price = (id, zone) => evs[id]?.zones[zone]?.price ?? 0n;
  const net = (id, p) => p - (p * BigInt(evs[id]?.royaltyBps ?? 0)) / 10000n;
  const royalty = (id) => `已扣 ${(evs[id]?.royaltyBps ?? 0) / 100}% 抽成`;
  const zl = (id, zone) => zoneLabel(metaOf[id], evs[id], zone);
  const poolZones = await Promise.all(poolSold.map((x) => contract.tickets(x.out.args.tokenId).then((t) => Number(t.zone))));

  const row = (l, kind, tag, id, detail, amount, sign) => ({ block: l.blockNumber, index: l.index, kind, tag, title: id ? title(id) : "", detail, amount, sign });
  const ev = (l) => Number(l.args.eventId);
  const items = [
    ...ordered.map((l) => row(l, "out", "購票", ev(l), `${zl(ev(l), Number(l.args.zone))} × ${l.args.qty}`, price(ev(l), Number(l.args.zone)) * BigInt(l.args.qty), "−")),
    ...registered.map((l) => {
      const id = ev(l), p1 = price(id, Number(l.args.pref1)), p2 = Number(l.args.pref2) === 255 ? 0n : price(id, Number(l.args.pref2));
      return row(l, "out", "抽選登記", id, "預付票款，沒中籤全額退回", p2 > p1 ? p2 : p1, "−");
    }),
    ...joined.map((l) => row(l, "out", "加入候補", ev(l), `${zl(ev(l), Number(l.args.zone))} 預付票款`, price(ev(l), Number(l.args.zone)), "−")),
    ...bought.map((l) => row(l, "out", "轉讓購入", ev(l), `票號 ${ticketNo(l.args.tokenId)}`, l.args.price, "−")),
    ...refunds.map((l) => row(l, "in", "退款", ev(l), "記入待提領", l.args.amount, "+")),
    ...sold.map((l) => row(l, "in", "轉讓收入", ev(l), `票號 ${ticketNo(l.args.tokenId)}・${royalty(ev(l))}`, net(ev(l), l.args.price), "+")),
    ...poolSold.map(({ release, out }, i) => row(out, "in", "釋出售出", ev(release), `票號 ${ticketNo(release.args.tokenId)}・${royalty(ev(release))}`, net(ev(release), price(ev(release), poolZones[i])), "+")),
    ...settled.map((l) => row(l, "in", "票款結算", ev(l), "活動開始後結算給主辦方", l.args.amount, "+")),
    ...withdrawals.map((l) => row(l, "move", "提領", 0, "從待提領轉進錢包", l.args.amount, "")),
  ].sort((a, b) => b.block - a.block || b.index - a.index);
  // 紀錄的時間用區塊時間（本機 demo 鏈被快轉時也和網站其他時間一致）
  const blocks = [...new Set(items.map((h) => h.block))];
  const times = Object.fromEntries(await Promise.all(blocks.map(async (b) => [b, (await provider.getBlock(b))?.timestamp])));
  return items.map((h) => ({ ...h, title: h.title || "提領到錢包", time: times[h.block] }));
}
