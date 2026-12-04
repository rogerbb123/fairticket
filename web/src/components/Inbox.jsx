// 通知：候補配到票、票被主辦方取消。這兩件事都是別人或平台觸發的（別人釋出、自動配對、主辦方審查），
// 粉絲原本要自己打開「我的票券」才會發現（2026-11-28 漏網檢查）。
// 只放已經發生、不會再變的事件；指定轉讓可能被收回，不放進來，免得顯示過時的訊息。
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useApp } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { queryLogs, ticketNo } from "../lib/chain";
import { reasonLabel } from "./Transparency";

// 已看過的位置存在這個瀏覽器（每個部署、每個帳號各一份）。讀寫失敗（私密視窗等）就當作沒看過
const keyOf = (cfg, suffix) => `fairticket.inbox.${cfg.deploymentId || `${cfg.contract}:${cfg.deployBlock}`}.${suffix}`;
function readNum(key) {
  try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; }
}
function writeNum(key, n) {
  try { localStorage.setItem(key, String(n)); } catch { /* 不能存就下次再顯示 */ }
}
// 第一次打開網站時的區塊：之前（例如種子資料）的事件不算新消息
async function sinceBlock(cfg, provider) {
  const k = keyOf(cfg, "since");
  const v = readNum(k);
  const now = await provider.getBlockNumber();
  if (v && v <= now) return v;
  writeNum(k, now); // 第一次，或存的高度比現在的鏈還高（本機鏈重開但部署代號相同時）
  return now;
}

export default function Inbox() {
  const { cfg, contract, address, tick } = useApp();
  const loc = useLocation();
  const [items, setItems] = useState([]);
  const seenKey = cfg && address ? keyOf(cfg, address.toLowerCase()) : null;

  useEffect(() => {
    if (!cfg || !contract || !address) return setItems([]);
    let alive = true;
    (async () => {
      const me = address.toLowerCase();
      const from = Math.max(await sinceBlock(cfg, contract.runner.provider), readNum(seenKey)) + 1;
      const [matched, revoked, metas] = await Promise.all([
        queryLogs(contract, contract.filters.TicketMatched(), from),
        queryLogs(contract, contract.filters.TicketRevoked(), from),
        listEventMeta().catch(() => []),
      ]);
      const title = (id) => metas.find((m) => Number(m.event_id) === id)?.title || `活動 #${id}`;
      const list = [
        ...matched.filter((l) => l.args.buyer.toLowerCase() === me).map((l) => ({
          block: l.blockNumber, kind: "ok",
          text: `候補配到票：${title(Number(l.args.eventId))} 票號 ${ticketNo(l.args.tokenId)}（以原價配給你）`,
        })),
        ...revoked.filter((l) => l.args.wallet.toLowerCase() === me).map((l) => ({
          block: l.blockNumber, kind: "bad",
          text: `你在${title(Number(l.args.eventId))}的票號 ${ticketNo(l.args.tokenId)} 被主辦方取消（${reasonLabel(l.args.reasonCode)}），已全額退款到錢包；有疑問可以在「我的票券」申訴`,
        })),
      ].sort((a, b) => a.block - b.block);
      if (alive) setItems(list);
    })().catch(() => alive && setItems([])); // 通知讀不到不影響其他功能
    return () => { alive = false; };
  }, [cfg, contract, address, tick, seenKey]);

  const dismiss = () => {
    if (seenKey && items.length) writeNum(seenKey, Math.max(...items.map((i) => i.block)));
    setItems([]);
  };
  // 打開「我的票券」就能看到細節，算是看過了
  useEffect(() => {
    if (loc.pathname === "/me" && items.length) dismiss();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.pathname, items.length]);

  if (!items.length || loc.pathname === "/me") return null;
  const bad = items.some((i) => i.kind === "bad");
  return (
    <div className={`notice inbox ${bad ? "bad" : "ok"}`} role="status" style={{ marginTop: 16 }}>
      <b>{items.length === 1 ? "你有 1 則新通知" : `你有 ${items.length} 則新通知`}</b>
      <ul style={{ margin: "6px 0", paddingLeft: 20 }}>
        {items.map((i, k) => <li key={k}>{i.text}</li>)}
      </ul>
      <div className="row" style={{ gap: 8 }}>
        <Link to="/me" className="btn small">查看我的票券</Link>
        <button className="btn small ghost" onClick={dismiss}>知道了</button>
      </div>
    </div>
  );
}
