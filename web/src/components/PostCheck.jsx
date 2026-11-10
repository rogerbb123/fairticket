// O4 轉賣貼文比對（AI-6，規格書 13.8）：貼上社群貼文 → AI 抽出票號 → 比對鏈上票券與持有人風險分數
// demo 只用自製的假貼文，不爬真實平台。
import { useState } from "react";
import { checkPost, listPosts, postSamples } from "../lib/api";
import { short } from "../lib/chain";
import { useApp } from "../lib/app";
import { explainError } from "../lib/errors";

const LEVEL = { high: "高風險", medium: "中風險", low: "低風險" };

export default function PostCheck({ eventId }) {
  const { signer, notify } = useApp();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [posts, setPosts] = useState(null);
  const [samples, setSamples] = useState(null);

  async function run(fn) {
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      notify("error", explainError(e), 6000);
    } finally {
      setBusy(false);
    }
  }

  const submit = () => run(async () => {
    const rec = await checkPost(signer, eventId, text);
    setPosts((p) => [rec, ...(p || [])]);
    setText("");
  });

  return (
    <div className="card">
      <h2>轉賣貼文比對</h2>
      <p className="small muted">貼上社群上的轉賣貼文，AI 會抽出活動、價格與票號，再比對鏈上是哪一張票、目前由誰持有、AI 風險分數多少。可整理成檢舉資料。</p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="例：【售】迎新晚會門票 票號 #12 加價 0.05 MEC，LINE: xxx" />
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn" disabled={busy || !text.trim()} onClick={submit}>{busy ? "分析中…" : "比對這則貼文"}</button>
        <button className="btn ghost small" disabled={busy} onClick={() => run(async () => setSamples((await postSamples(signer, eventId)).samples))}>載入範例假貼文</button>
        <button className="btn ghost small" disabled={busy} onClick={() => run(async () => setPosts((await listPosts(signer, eventId)).posts))}>查看過去紀錄</button>
      </div>

      {samples && (
        <ul className="list small" style={{ marginTop: 10 }}>
          {samples.map((s, i) => (
            <li key={i} className="row between">
              <span style={{ flex: 1 }}>{s}</span>
              <button className="btn ghost small" onClick={() => setText(s)}>使用</button>
            </li>
          ))}
        </ul>
      )}

      {posts?.length === 0 && <p className="small muted" style={{ marginTop: 10 }}>還沒有比對紀錄。</p>}
      {posts?.map((p) => <PostResult key={p.id} p={p} />)}
    </div>
  );
}

function PostResult({ p }) {
  const { parsed, match } = p;
  const hit = match.tickets.find((t) => t.tokenId === match.tokenId);
  return (
    <div className="card flat" style={{ marginTop: 12 }}>
      <p className="small" style={{ whiteSpace: "pre-wrap" }}>{p.text}</p>
      <div className="row small" style={{ gap: 6 }}>
        <span className={`badge ${parsed.is_resale ? "warn" : ""}`}>{parsed.is_resale ? "轉賣貼文" : "不像轉賣"}</span>
        {parsed.price != null && <span className="badge">開價 {parsed.price} {parsed.currency}</span>}
        {match.markup != null && <span className={`badge ${match.markup > 1 ? "bad" : "ok"}`}>原價的 {match.markup} 倍</span>}
        {parsed.contact && <span className="badge">聯絡：{parsed.contact}</span>}
        <span className="badge">{p.method === "llm" ? "AI 解析" : "規則解析"}</span>
      </div>
      {match.tickets.length === 0 && <div className="notice warn" style={{ marginTop: 8 }}>貼文中沒有找到票號，無法比對到特定票券。</div>}
      {match.tickets.map((t) => (
        <div key={t.tokenId} className={`notice ${t.sameEvent && t.risk?.level === "high" ? "bad" : t.sameEvent ? "warn" : ""}`} style={{ marginTop: 8 }}>
          {!t.found ? <>票號 #{t.tokenId}：鏈上沒有這張票（可能是假票號）。</>
            : !t.sameEvent ? <>票號 #{t.tokenId}：不是這場活動的票。</>
            : (
              <>
                <b>票號 #{t.tokenId}</b>：目前持有人 <code>{short(t.owner)}</code>（匿名代號 <code>{t.holderPrefix}…</code>）
                {t.used ? "，已入場" : t.inPool ? "，已在候補池" : ""}
                {t.risk ? <>；AI 風險 <b>{t.risk.score}</b>（{LEVEL[t.risk.level]}）{t.risk.explanation ? `：${t.risk.explanation}` : ""}</> : "；尚無風險分數（請先重新分析）"}
              </>
            )}
        </div>
      ))}
      {hit && hit.risk?.level === "high" && <p className="hint">持有人同時被 AI 標為高風險，可在上方名單中選原因「發現私下加價轉賣的證據」取消這張票。</p>}
    </div>
  );
}
