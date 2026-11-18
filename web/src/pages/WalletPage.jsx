// F7 錢包：餘額、待提領、紀錄（AD-2：先記帳、後提領）
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad } from "../lib/app";
import { KIND } from "../lib/relay";
import { mec, queryLogs, short } from "../lib/chain";
import { ErrorBox, Loading, NeedAccount } from "../components/ui";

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
    const from = cfg.deployBlock || 0;
    const [refunds, withdrawals] = await Promise.all([
      queryLogs(contract, contract.filters.Refunded(null, address), from),
      queryLogs(contract, contract.filters.Withdrawn(address), from),
    ]);
    const history = [
      ...refunds.map((l) => ({ block: l.blockNumber, text: `活動 #${l.args.eventId} 退款記入`, amount: l.args.amount, sign: "+" })),
      ...withdrawals.map((l) => ({ block: l.blockNumber, text: "提領到錢包", amount: l.args.amount, sign: "" })),
    ].sort((a, b) => b.block - a.block);
    return { balance, credits, history };
  }, [address]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;

  return (
    <>
      <div className="wallet-hero">
        <div>
          <div className="wallet-k">待提領</div>
          <div className="wallet-v">{mec(data.credits)}</div>
        </div>
        <dl className="wallet-side">
          <div><dt>錢包餘額</dt><dd>{mec(data.balance)}</dd></div>
          <div><dt>{cfg.chainId === 31337 ? "本機測試鏈" : "ME Network 測試網"}</dt><dd><code>{short(address)}</code></dd></div>
        </dl>
        <button className="btn wallet-btn" disabled={data.credits === 0n}
          onClick={() => act(KIND.withdraw, {}, (c) => c.withdraw(), { pending: "提領中…", success: "已提領到你的錢包" })}>
          {data.credits === 0n ? "目前沒有可提領的款項" : `提領 ${mec(data.credits)}`}
        </button>
        <p className="hint">退款、轉讓收入都會先記在這裡，由你自己提領，確保款項安全。{cfg.relay && "提領、領票、釋出、轉讓、退票都只需要簽名，手續費由平台代付。"}</p>
      </div>
      <div className="wallet-cols">
      <div className="card">
        <h2>收票地址</h2>
        <div className="share-link">
          <QRCodeSVG value={address} size={110} marginSize={1} />
          <div style={{ minWidth: 0 }}>
            <p className="small" style={{ marginTop: 0 }}>朋友要把票轉給你時，把這個地址給他。之後他會傳一個轉讓連結，你打開確認付款就完成了。</p>
            <code className="small">{address}</code>
            <div><button type="button" className="btn small ghost" style={{ marginTop: 6 }} onClick={() => navigator.clipboard?.writeText(address)}>複製地址</button></div>
          </div>
        </div>
      </div>
      <div className="card">
        <h2>紀錄</h2>
        {!data.history.length && <p className="muted small">尚無紀錄</p>}
        <ul className="list">
          {data.history.map((h, i) => (
            <li key={i} className="row between small">
              <span>{h.text}</span>
              <b>{h.sign}{mec(h.amount)}</b>
            </li>
          ))}
        </ul>
      </div>
      </div>
    </>
  );
}
