// 透明度與申訴（對應「帳號被誤判停權、申訴不透明」）
//   AppealBox：被取消票券的持票人查看原因、提出申訴、看主辦方回覆
//   OrganizerAppeals：主辦方查看與回覆申訴
//   TransparencyReport：公開統計（取消票券依原因、退款、轉讓、入場、申訴件數），任何人都看得到
import { useState } from "react";
import { useApp, useLoad } from "../lib/app";
import { appealStats, eventAppeals, myAppeals, replyAppeal, submitAppeal } from "../lib/api";
import { REFUND_REASONS, REVOKE_REASONS } from "../lib/config";
import { mec, queryLogs, short } from "../lib/chain";
import { explainError } from "../lib/errors";

export const reasonLabel = (code) => REVOKE_REASONS.find((r) => r.code === Number(code))?.label || `原因代碼 ${code}`;

export function AppealBox({ eventId, tokenId }) {
  const { signer, notify } = useApp();
  const [state, setState] = useState({ step: "idle", appeal: null }); // idle | loading | form | sent
  const [text, setText] = useState("");

  async function open() {
    setState({ step: "loading", appeal: null });
    try {
      const list = await myAppeals(signer);
      const appeal = list.find((a) => Number(a.event_id) === Number(eventId) && Number(a.token_id) === Number(tokenId)) || null;
      if (appeal) setText(appeal.message);
      setState({ step: appeal ? "sent" : "form", appeal });
    } catch (e) {
      notify("error", explainError(e));
      setState({ step: "idle", appeal: null });
    }
  }

  async function submit() {
    if (!text.trim()) return notify("error", "請寫下申訴內容");
    try {
      await submitAppeal(signer, eventId, tokenId, text.trim());
      notify("success", "已送出申訴，主辦方會在後台看到");
      await open();
    } catch (e) {
      notify("error", explainError(e));
    }
  }

  if (state.step === "idle") return <button className="btn small ghost" onClick={open}>申訴／查看進度</button>;
  if (state.step === "loading") return <span className="muted small">讀取中…</span>;
  const a = state.appeal;
  if (a?.status === "replied") {
    return (
      <div className="appeal">
        <div className="small"><b>你的申訴：</b>{a.message}</div>
        <div className="small appeal-reply"><b>主辦方回覆：</b>{a.reply}</div>
      </div>
    );
  }
  return (
    <div className="appeal">
      {a && <p className="small muted" style={{ margin: 0 }}>已送出，等待主辦方回覆。回覆前可以修改內容。</p>}
      <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder="說明你的情況，例如：我是本人購票，沒有轉賣，請重新審查。" aria-label="申訴內容" />
      <button className="btn small" onClick={submit}>{a ? "更新申訴" : "送出申訴"}</button>
    </div>
  );
}

export function OrganizerAppeals({ eventId }) {
  const { signer, notify } = useApp();
  const [list, setList] = useState(null);
  const [drafts, setDrafts] = useState({});

  async function load() {
    try {
      setList(await eventAppeals(signer, eventId));
    } catch (e) {
      notify("error", explainError(e));
    }
  }
  // C-12：同一張票可能有不同錢包各自申訴
  const draftKey = (a) => `${a.token_id}:${a.wallet}`;
  async function reply(a) {
    const text = (drafts[draftKey(a)] || "").trim();
    if (!text) return notify("error", "請寫下回覆內容");
    try {
      await replyAppeal(signer, eventId, a.token_id, text, a.wallet);
      notify("success", "已回覆");
      await load();
    } catch (e) {
      notify("error", explainError(e));
    }
  }

  return (
    <div className="card">
      <h2>申訴</h2>
      <p className="small muted">被取消票券的持票人可以申訴。內容只有你看得到，公開驗證頁只顯示件數與已回覆件數。</p>
      {list === null ? (
        <button className="btn small ghost" onClick={load}>載入申訴（需要錢包簽章）</button>
      ) : list.length === 0 ? (
        <p className="muted small">目前沒有申訴。</p>
      ) : (
        <ul className="list">
          {list.map((a) => (
            <li key={draftKey(a)} className="stack">
              <div className="row between small">
                <span>票號 #{a.token_id} · <code>{short(a.wallet)}</code> · {reasonLabel(a.reason_code)}</span>
                <span className={`badge ${a.status === "replied" ? "ok" : "warn"}`}>{a.status === "replied" ? "已回覆" : "待回覆"}</span>
              </div>
              <div className="small">{a.message}</div>
              {a.status === "replied" ? (
                <div className="small appeal-reply"><b>你的回覆：</b>{a.reply}</div>
              ) : (
                <div className="stack">
                  <textarea value={drafts[draftKey(a)] || ""} onChange={(e) => setDrafts((d) => ({ ...d, [draftKey(a)]: e.target.value }))} maxLength={500}
                    placeholder="例如：已重新審查。取消的票款已全額退回；若確認誤判，將以指定轉讓補發。" aria-label={`回覆票號 ${a.token_id}`} />
                  <button className="btn small" onClick={() => reply(a)}>送出回覆</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 公開的透明度報告：全部從鏈上事件計算（申訴件數來自身分驗證服務） */
export function TransparencyReport({ eventId }) {
  const { contract, cfg } = useApp();
  const { data } = useLoad(async () => {
    const f = contract.filters;
    const q = (filter) => queryLogs(contract, filter, cfg.deployBlock);
    const [revoked, refunded, transferred, released, checked, returned, windows, stats] = await Promise.all([
      q(f.TicketRevoked(eventId)), q(f.Refunded(eventId)), q(f.TicketTransferred(eventId)), q(f.TicketReleased(eventId)), q(f.CheckedIn(eventId)),
      q(f.TicketReturned(eventId)), q(f.RefundWindowOpened(eventId)), appealStats(eventId),
    ]);
    const byReason = {};
    for (const l of revoked) byReason[Number(l.args.reasonCode)] = (byReason[Number(l.args.reasonCode)] || 0) + 1;
    const refundSum = refunded.reduce((s, l) => s + l.args.amount, 0n);
    const windowsList = windows.map((l) => ({ until: Number(l.args.until), fee: Number(l.args.feeBps), reason: Number(l.args.reasonCode) }));
    return { revoked: revoked.length, byReason, refunds: refunded.length, refundSum, transfers: transferred.length, releases: released.length, checkins: checked.length, returned: returned.length, windows: windowsList, stats };
  }, [eventId]);

  if (!data) return null;
  return (
    <div className="card">
      <h2>透明度報告</h2>
      <p className="small muted">以下數字全部來自鏈上紀錄（申訴件數除外），任何人都能查證。</p>
      <div className="stats" style={{ marginBottom: 12 }}>
        <div className="stat"><div className="k">主辦方取消票券</div><div className="v">{data.revoked}</div></div>
        <div className="stat"><div className="k">退款筆數</div><div className="v">{data.refunds}</div></div>
        <div className="stat"><div className="k">指定轉讓</div><div className="v">{data.transfers}</div></div>
        <div className="stat"><div className="k">釋出到候補池</div><div className="v">{data.releases}</div></div>
        <div className="stat"><div className="k">已入場</div><div className="v">{data.checkins}</div></div>
        <div className="stat"><div className="k">退票</div><div className="v">{data.returned}</div></div>
        {data.stats && <div className="stat"><div className="k">申訴（已回覆）</div><div className="v">{data.stats.total}（{data.stats.replied}）</div></div>}
      </div>
      {data.revoked > 0 && (
        <ul className="list small">
          {Object.entries(data.byReason).map(([code, n]) => <li key={code} className="row between"><span>{reasonLabel(code)}</span><b>{n} 張</b></li>)}
        </ul>
      )}
      {data.windows.length > 0 && (
        <ul className="list small">
          {data.windows.map((w, i) => (
            <li key={i} className="row between">
              <span>主辦方開放退票：{REFUND_REASONS.find((r) => r.code === w.reason)?.label || `原因 ${w.reason}`}</span>
              <b>手續費 {w.fee / 100}%</b>
            </li>
          ))}
        </ul>
      )}
      <p className="hint">退款合計 {mec(data.refundSum)}。取消票券一律全額退款給持票人，票會回到候補池配給下一位。AI 只負責標記，取消一定由主辦方選擇原因後執行。</p>
    </div>
  );
}
