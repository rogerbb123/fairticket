import { TxButton } from "./ui";
import { mec } from "../lib/chain";
// O4 轉賣貼文比對（AI-6，規格書 13.8）：貼上社群貼文 → AI 抽出票號 → 比對鏈上票券與持有人風險分數
// demo 只用自製的假貼文，不爬真實平台。
import { useState } from "react";
import { checkPost, listPosts, postSamples } from "../lib/api";
import { short } from "../lib/chain";
import { useApp } from "../lib/app";
import { explainError } from "../lib/errors";
import { CopyButton } from "./ui";
import { REVOKE_REASONS } from "../lib/config";

const LEVEL = { high: "高風險", medium: "中風險", low: "低風險" };

// 從貼文取消時預選的原因：發現私下加價轉賣的證據
const RESALE_REASON = 2;

export default function PostCheck({ eventId, eventTitle, liveTicket, canRevoke, onRevoke, accounts = [] }) {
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
      <p className="small muted">貼上社群上的轉賣貼文，AI 會抽出活動、價格與票號，再比對鏈上是哪一張票、目前由誰持有、AI 風險分數多少。確認是加價轉賣後，可以直接取消那張票，或複製檢舉資料。範例的最後 3 則是不該抓的貼文（收票、原價讓票、假票號）。</p>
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
              <button className="btn ghost small" onClick={() => { setText(s); setSamples(null); }}>使用</button>
            </li>
          ))}
        </ul>
      )}

      {posts?.length === 0 && <p className="small muted" style={{ marginTop: 10 }}>還沒有比對紀錄。</p>}
      {posts?.map((p) => <PostResult key={p.id} p={p} eventTitle={eventTitle} liveTicket={liveTicket} canRevoke={canRevoke} onRevoke={onRevoke} accounts={accounts} />)}
    </div>
  );
}

function PostResult({ p, eventTitle, liveTicket, canRevoke, onRevoke, accounts }) {
  const [code, setCode] = useState(RESALE_REASON);
  const { parsed, match } = p;
  const hit = match.tickets.find((t) => t.tokenId === match.tokenId);
  const live = hit && liveTicket?.(hit.tokenId, hit.holderPrefix); // 持有人要和比對當時相同
  const faceValue = match.markup != null && match.markup <= 1;
  // 取消按鈕只給「判斷是轉賣、不是原價、這場的票、現在還能取消」的情況；閒聊或收票裡的數字不算
  const revocable = parsed.is_resale && !faceValue && hit?.sameEvent && live && canRevoke;


  return (
    <div className="card flat" style={{ marginTop: 12 }}>
      <p className="small" style={{ whiteSpace: "pre-wrap" }}>{p.text}</p>
      <div className="row small" style={{ gap: 6 }}>
        <span className={`badge ${parsed.is_resale ? "warn" : ""}`}>{parsed.is_resale ? "轉賣貼文" : "不像轉賣"}</span>
        {parsed.price != null && <span className="badge">開價 {parsed.price} {parsed.currency}</span>}
        {match.markup != null && <span className={`badge ${match.markup > 1 ? "bad" : "ok"}`}>原價的 {match.markup} 倍</span>}
        {parsed.price != null && parsed.currency === "TWD" && <span className="badge">以新台幣開價，無法直接和原價比較</span>}
        {parsed.contact && <span className="badge">聯絡：{parsed.contact}</span>}
        <span className="badge">{p.method === "llm" ? "AI 解析" : "規則解析"}</span>
      </div>
      {match.tickets.length === 0 && parsed.is_resale && <div className="notice warn" style={{ marginTop: 8 }}>貼文中沒有找到票號，無法比對到特定票券。可以改看上方的資金關係圖，或請持票人出示入場碼核對。</div>}
      {match.tickets.length === 0 && !parsed.is_resale && <p className="hint">這則看起來不是在賣票（例如收票或閒聊），不需要處理。</p>}
      {match.tickets.map((t) => (
        <div key={t.tokenId} className={`notice ${t.sameEvent && t.risk?.level === "high" ? "bad" : t.sameEvent ? "warn" : ""}`} style={{ marginTop: 8 }}>
          {!t.found ? <>票號 #{t.tokenId}：鏈上沒有這張票（可能是假票號，買了會被騙）。</>
            : !t.sameEvent ? <>票號 #{t.tokenId}：不是這場活動的票。</>
            : (
              <>
                <b>票號 #{t.tokenId}</b>：比對時的持有人 <code>{short(t.owner)}</code>（匿名代號 <code>{t.holderPrefix}…</code>）
                {t.used ? "，已入場" : t.inPool ? "，已在候補池" : ""}
                {t.risk ? <>；AI 風險 <b>{t.risk.score}</b>（{LEVEL[t.risk.level]}）{t.risk.explanation ? `：${t.risk.explanation}` : ""}</> : "；尚無風險分數（請先重新分析）"}
                {(() => {
                  // 貼文直接連回金流：持有人屬於關係圖上的哪個群組
                  const a = t.holderPrefix && accounts.find((x) => x.nullifier.toLowerCase().startsWith(t.holderPrefix.toLowerCase()));
                  return a && a.clusterSize >= 3 ? <>。持有人屬於上方資金關係圖中 <b>{a.clusterSize} 人的群組</b></> : null;
                })()}
              </>
            )}
        </div>
      ))}

      {parsed.is_resale && faceValue && hit?.sameEvent && <p className="hint">以原價讓票不違規，不需要取消；可以回覆對方改用官方的「指定轉讓」或「釋出到候補池」，買家才不會被騙。</p>}
      {!parsed.is_resale && match.tickets.length > 0 && <p className="hint">這則看起來不是在賣票（例如收票或閒聊），貼文裡的數字不一定是票號，不建議據此取消。</p>}
      {parsed.is_resale && !faceValue && hit?.sameEvent && !live && <p className="hint">這張票現在已入場、在候補池、已被取消，或已經換人持有（例如取消後配給了候補），不能再用這則貼文取消。</p>}
      {parsed.is_resale && !faceValue && hit?.sameEvent && live && !canRevoke && <p className="hint">活動已開始，不能再取消票券。</p>}

      <div className="row" style={{ marginTop: 10, gap: 8, flexWrap: "wrap" }}>
        {revocable && (
          <>
            <select style={{ flex: 1, minWidth: 160 }} value={code} onChange={(e) => setCode(Number(e.target.value))} aria-label="取消原因">
              {REVOKE_REASONS.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
            </select>
            <TxButton className="btn small danger" onClick={() => onRevoke(hit.tokenId, code, hit.holderPrefix)} confirm={`再按一次確認取消票券 #${hit.tokenId}（全額退款、會留下鏈上紀錄）`}>取消票券 #{hit.tokenId} 並退款 {mec(live.refundAmount)}</TxButton>
          </>
        )}
        {hit?.found && <CopyButton className="btn ghost small" text={() => reportText(p, eventTitle)} label="複製檢舉資料" />}
      </div>
      {revocable && !hit.risk && <p className="hint">這位持有人還沒有 AI 風險分數（按上方「重新分析鏈上資料」）；取消前請先確認貼文確實是這張票的持有人發的。</p>}
      {revocable && hit.risk && hit.risk.level !== "high" && <p className="hint">持有人沒有被 AI 標為高風險，可能是一般粉絲臨時轉手；取消前請先確認貼文確實是這張票的持有人發的。</p>}
    </div>
  );
}

// 檢舉資料：給平台檢舉或留存用。只放匿名代號前 8 碼與錢包短地址，不放完整代號或任何身分資料
function reportText(p, eventTitle) {
  const { parsed, match } = p;
  const lines = [
    `【FairTicket 轉賣檢舉資料】${eventTitle}`,
    `比對時間：${new Date(p.created_at || Date.now()).toLocaleString("zh-TW")}`,
    "",
    "貼文內容：",
    p.text,
    "",
    `判斷：${parsed.is_resale ? "轉賣貼文" : "不像轉賣"}${parsed.price != null ? `；開價 ${parsed.price} ${parsed.currency}` : ""}${match.markup != null ? `（原價的 ${match.markup} 倍）` : ""}`,
  ];
  if (parsed.contact) lines.push(`聯絡方式：${parsed.contact}`);
  for (const t of match.tickets) {
    if (!t.found) lines.push(`票號 #${t.tokenId}：鏈上沒有這張票（可能是假票號）`);
    else if (!t.sameEvent) lines.push(`票號 #${t.tokenId}：不是這場活動的票`);
    else lines.push(`票號 #${t.tokenId}：比對時持有人 ${short(t.owner)}（匿名代號 ${t.holderPrefix}…）${t.risk ? `，AI 風險 ${t.risk.score}（${LEVEL[t.risk.level]}）` : ""}；公開查票：${window.location.origin}/check/${t.tokenId}`);
  }
  lines.push("", "AI 只負責標記，是否處分由主辦方確認。");
  return lines.join("\n");
}
