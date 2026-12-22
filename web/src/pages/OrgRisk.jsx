import { isId } from "../lib/ids";
// O4 AI 風險儀表板：分數排行、群組關係圖、中文說明；人工審查後才可取消票券（AI-2～AI-4、AD-1）
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { hexlify, keccak256 } from "ethers";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta, getRisk, markReviewed, getSybilDrill, putEventMeta, recomputeRisk, runSybilDrill } from "../lib/api";
import { downloadJson } from "./OrgCreate";
import { loadEvent, loadTickets, mec, short } from "../lib/chain";
import { REVOKE_REASONS } from "../lib/config";
import { explainError } from "../lib/errors";
import { TxButton, ErrorBox, Loading, NeedAccount } from "../components/ui";
import RiskGraph from "../components/RiskGraph";
import PostCheck from "../components/PostCheck";
import { ModelEval, ScoreBar, ScoreHistogram } from "../components/RiskCharts";

const LEVEL = { high: "高風險", medium: "中風險", low: "低風險" };

export default function OrgRisk() {
  const { id } = useParams();
  return (
    <div className="page wide">
      <NeedAccount text="請先在右上角選擇主辦方帳號">
        <Content key={id} />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { id } = useParams();
  const { cfg, contract, signer, address, account, notify, send, txLink, refresh } = useApp();
  const now = useNow();
  const [risk, setRisk] = useState(null);
  const [busy, setBusy] = useState(false); // false | "view" | "recompute"
  const [filter, setFilter] = useState("flagged");
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState({});
  const [drill, setDrill] = useState(null); // 紅隊演練的進度（存在身分驗證服務，換頁或服務重開都還在）
  const [drillKey, setDrillKey] = useState(0);

  // 演練還沒處理完就持續更新進度；開獎後人頭領完票時重新讀票券，取消按鈕才會出現
  useEffect(() => {
    if (!isId(id) || !cfg?.demoTools) return undefined;
    let alive = true;
    let timer = null;
    let lastState = null;
    const poll = async () => {
      try {
        const { drill: d } = await getSybilDrill(id);
        if (!alive) return;
        setDrill(d);
        // 開獎了（可能是在別的分頁）或處理完了：重新讀活動與票券，狀態文字與取消按鈕才會跟上
        const key = d ? `${d.state}:${d.eventStatus ?? ""}` : null;
        if (lastState !== null && key !== lastState) refresh();
        lastState = key;
        if (d && (d.state === "waiting" || d.state === "processing")) timer = setTimeout(poll, 4000);
      } catch {
        if (alive) timer = setTimeout(poll, 10000);
      }
    };
    poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [id, cfg?.demoTools, drillKey]);

  const { data, error, loading } = useLoad(async () => {
    if (!isId(id)) return { ev: null };
    const [ev, meta, tickets] = await Promise.all([loadEvent(contract, id), getEventMeta(id), loadTickets(contract)]);
    return { ev, meta, tickets: tickets.filter((t) => t.eventId === Number(id) && !t.inPool).map((t) => ({ ...t, refundAmount: ev?.zones[t.zone]?.price ?? 0n })) };
  }, [id]);

  async function load(fn) {
    setBusy(fn === recomputeRisk ? "recompute" : "view");
    try {
      setRisk(await fn(signer, id));
    } catch (e) {
      notify("error", explainError(e), 6000);
    } finally {
      setBusy(false);
    }
  }

  // 分數先回來，AI 的中文說明在背景寫（約 1–2 分鐘）：寫完前每 8 秒重新讀一次。
  // 瀏覽器錢包每次讀都要簽名，不自動重讀，改提示按「重新載入」。
  const autoPoll = account?.kind !== "injected";
  useEffect(() => {
    if (!risk?.explaining || !autoPoll || !signer) return undefined;
    const t = setTimeout(() => getRisk(signer, id).then(setRisk).catch(() => {}), 8000);
    return () => clearTimeout(t);
  }, [risk, autoPoll, signer, id]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  const { ev, meta, tickets } = data;
  if (!ev) return <div className="notice bad">找不到此活動</div>;
  if (ev.organizer.toLowerCase() !== address.toLowerCase()) return <div className="notice bad">只有這場活動的主辦方可以查看風險分數。</div>;

  const accounts = risk?.accounts || [];
  // 開獎後人頭還在領票／釋出／轉讓：這時重新分析看到的是做到一半的鏈上資料
  const crewBusy = !!drill && (drill.state === "processing" || (drill.state === "waiting" && (drill.eventStatus === 4 || ev.status === "Drawn")));
  const counts = { high: 0, medium: 0, low: 0 };
  accounts.forEach((a) => counts[a.level]++);
  const shown = accounts.filter((a) => (filter === "flagged" ? a.level !== "low" : filter === "all" ? true : a.level === filter));
  const ticketOf = (nullifier) => tickets.find((t) => t.holder === nullifier && !t.used);
  const groups = groupAccounts(shown);

  async function review(a) {
    try {
      await markReviewed(signer, id, a.nullifier, true);
      await load(getRisk);
    } catch (err) {
      notify("error", explainError(err));
    }
  }

  async function reviewAll(members) {
    setBusy(true);
    try {
      const todo = members.filter((m) => !m.reviewed);
      for (const a of todo) await markReviewed(signer, id, a.nullifier, true);
      setRisk(await getRisk(signer, id));
      notify("success", `已標記 ${todo.length} 個帳號為已審查`);
    } catch (err) {
      notify("error", explainError(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(a) {
    const t = ticketOf(a.nullifier);
    const code = Number(reason[a.nullifier] || 0);
    if (!code) return notify("error", "請先選擇取消原因");
    if (!window.confirm(`確定取消票券 #${t.tokenId}？持有人會自動取得全額退款，座位會配給下一位候補。此動作會留下鏈上紀錄。`)) return;
    const rc = await send((c) => c.revokeTicket(t.tokenId, code), { pending: "取消票券中…", success: REVOKED(t.tokenId) });
    if (rc) await markReviewed(signer, id, a.nullifier, true).then(() => load(getRisk)).catch(() => {});
  }

  // 從轉賣貼文比對結果直接取消（AI-6 → AD-1）：以現在鏈上的票為準，而且持有人要和比對當時是同一人。
  // 取消後票會自動配給候補的下一位，同一個票號換成無辜的新持有人，不能再拿舊貼文取消（2026-11-28 瀏覽器實測）
  const liveTicket = (tokenId, holderPrefix) => tickets.find((t) => t.tokenId === tokenId && !t.used
    && (!holderPrefix || t.holder.toLowerCase().startsWith(holderPrefix.toLowerCase())));
  async function revokeFromPost(tokenId, code, holderPrefix) {
    const t = liveTicket(tokenId, holderPrefix);
    if (!t) return notify("error", `票券 #${tokenId} 已入場、已在候補池、已被取消或已經換人持有，不能再取消`);
    if (!code) return notify("error", "請先選擇取消原因");
    if (!window.confirm(`確定取消票券 #${tokenId}？持有人會自動取得全額退款，座位會配給下一位候補。此動作會留下鏈上紀錄。`)) return;
    const rc = await send((c) => c.revokeTicket(tokenId, code), { pending: "取消票券中…", success: REVOKED(tokenId) });
    if (rc) await markReviewed(signer, id, t.holder, true).then(() => load(getRisk)).catch(() => {});
  }

  return (
    <>
      <p className="small"><Link to={`/org/${id}`}>← {meta?.title || `活動 #${id}`}</Link></p>
      <h1>AI 黃牛偵測</h1>
      <p className="muted small">分析鏈上的資金來源、登記時間與轉讓關係，找出「看起來是不同人、行為卻像同一個集團」的帳號。AI 只負責標記與解釋，是否取消票券由你決定。分數只有你看得到，不會公開或上鏈。</p>

      {/* 看過分數後，主要動作是「重新分析」；還沒看時是「簽章並查看分數」 */}
      <div className="row" style={{ marginBottom: 12 }}>
        <button className={risk ? "btn ghost" : "btn"} disabled={!!busy} onClick={() => load(getRisk)}>{busy === "view" ? "讀取中…" : risk ? "重新載入" : "簽章並查看分數"}</button>
        <button className={risk ? "btn" : "btn ghost"} disabled={!!busy || crewBusy} onClick={() => load(recomputeRisk)}>{crewBusy ? "人頭處理中，完成後才能重新分析" : busy === "recompute" ? "AI 分析鏈上資料中…" : "重新分析鏈上資料"}</button>
      </div>

      {risk && !risk.computed && <div className="notice">這場活動還沒分析過，請按「重新分析鏈上資料」（約 10 秒）。</div>}
      {risk?.explaining && <div className="notice">分數已算好。AI 正在為每個可疑帳號撰寫中文說明（約 1–2 分鐘），先顯示規則產生的說明{autoPoll ? "，寫好會自動更新" : "，稍後按「重新載入」查看"}。</div>}

      {accounts.length > 0 && (
        <>
          <div className="stats lead-bad" style={{ marginBottom: 12 }}>
            <div className="stat"><div className="k">分析帳號</div><div className="v">{accounts.length}</div></div>
            <div className="stat bad"><div className="k">高風險</div><div className="v" style={{ color: "var(--bad)" }}>{counts.high}</div></div>
            <div className="stat"><div className="k">中風險</div><div className="v" style={{ color: "var(--warn)" }}>{counts.medium}</div></div>
            <div className="stat"><div className="k">已審查</div><div className="v">{accounts.filter((a) => a.reviewed).length}</div></div>
          </div>

          <TransferStats accounts={accounts} />

          <div className="card">
            <h2>資金關係圖</h2>
            <p className="hint">每個框是一個群組，由左到右是完整的金流：上游金主 → 資金來源 → 登記者 → 買家 → 回收錢包。圓點是登記者（數字＝風險分數，右上角的小方塊表示有拿到票），錢包圖示是金主或回收錢包；箭頭上的光點是錢的流向。交易所人人都用，不算關係，只用灰線標示錢從那裡來。圖下方的「路徑說明」把同一個群組照順序寫成文字。</p>
            <RiskGraph graph={risk.graph} accounts={accounts} selected={selected} onSelect={setSelected} />
          </div>

          <div className="card">
            <h2>分數分布</h2>
            <p className="hint">正常帳號集中在左邊低分；3 人以上群組的成員（桃紅）若集中在右邊，就是「多個人頭由同一人操控」的集團。</p>
            <ScoreHistogram accounts={accounts} />
          </div>

          <div className="row between" style={{ marginBottom: 12 }}>
            <div className="segmented" role="tablist" aria-label="篩選">
              {[["flagged", "需審查"], ["high", "高風險"], ["medium", "中風險"], ["all", "全部"]].map(([k, l]) => (
                <button key={k} type="button" role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{l}</button>
              ))}
            </div>
            <span className="muted small">{groups.length} 組 · {shown.length} 個帳號</span>
          </div>

          {groups.map((g) => (
            <RiskGroup ev={ev} key={g.key} g={g} selected={selected} onSelect={setSelected} ticketOf={ticketOf}
              canRevoke={ev.status === "Drawn" && now < ev.startTime} reason={reason} setReason={setReason} revoke={revoke}
              review={review} reviewAll={reviewAll} busy={!!busy} />
          ))}
          {ev.status === "Drawn" && now >= ev.startTime && <p className="hint">活動已開始，不能再取消票券（避免持票人到了現場才被取消）。有疑慮的票請由驗票人員在現場處理。</p>}
          <p className="hint">分數為模擬資料上調整的模型輸出，可能誤判正常的團體行為（例如社團幹部統一儲值、公司福委會補助）。請在取消前人工確認。</p>
        </>
      )}
      {/* 順序照 demo 講的：分數與關係圖 → 帳號 → 轉賣貼文 → 模型準不準；紅隊演練是加演，放最後 */}
      <PostCheck eventId={Number(id)} eventTitle={meta?.title || `活動 #${id}`} liveTicket={liveTicket}
        canRevoke={ev.status === "Drawn" && now < ev.startTime} onRevoke={revokeFromPost} accounts={accounts} />
      <ModelEval />
      {cfg?.demoTools && (
        <SybilDrill eventId={Number(id)} ev={ev} meta={meta} signer={signer} notify={notify} txLink={txLink} disabled={!!busy}
          drill={drill} onDrill={(d) => { setDrill(d); setDrillKey((k) => k + 1); }} onDone={() => load(recomputeRisk)} />
      )}
    </>
  );
}

// 整場的轉讓與釋出概況（2026-11-14 紅隊評估）：找真人當人頭、鏈下收錢、0 元轉讓給買家，個別看和「送朋友」一模一樣，
// AI 不會因此把個人標成高風險；但整場有很多人這樣做時，主辦方從比例看得出來。只呈現數字，不指控個人。
// 門檻是經驗值：模擬裡正常人幾乎不會把票全部轉出；20 個人頭占 220 人登記時，轉出比例約 10%。
const GIVEAWAY_WARN_RATIO = 0.08, GIVEAWAY_WARN_MIN = 5;
function TransferStats({ accounts }) {
  const got = accounts.filter((a) => a.features?.acquired);
  if (!got.length) return null;
  const gave = got.filter((a) => a.features.gave_away_all);
  const free = gave.filter((a) => (a.features.transfer_discount ?? 0) >= 0.99);
  const fast = got.filter((a) => a.features.release_after_claim_hr != null && a.features.release_after_claim_hr < 24);
  const pct = (n) => `${Math.round((100 * n) / got.length)}%`;
  const warn = gave.length >= GIVEAWAY_WARN_MIN && gave.length / got.length >= GIVEAWAY_WARN_RATIO;
  return (
    <div className="card full">
      <h2>轉讓與釋出概況</h2>
      <p className="hint">整場的統計，不針對個人。把票送給朋友很正常，但比例很高時，可能有人找真人代買、私下收錢後轉給買家；這種做法從單一帳號看不出來。</p>
      <div className="stats">
        <div className="stat"><div className="k">拿到票的帳號</div><div className="v">{got.length}</div></div>
        <div className="stat"><div className="k">把票全部轉給別人</div><div className="v" style={warn ? { color: "var(--warn)" } : undefined}>{gave.length}<span className="small muted">（{pct(gave.length)}）</span></div></div>
        <div className="stat"><div className="k">其中以 0 元轉出</div><div className="v">{free.length}</div></div>
        <div className="stat"><div className="k">領票後一天內釋出</div><div className="v">{fast.length}<span className="small muted">（{pct(fast.length)}）</span></div></div>
      </div>
      {warn && <div className="notice" style={{ marginTop: 10 }}>把票全部轉出的比例偏高（{pct(gave.length)}）。這不代表個別帳號有問題，取消票券前請先個別確認；下一場熱門活動可以考慮「不開放轉讓＋每人限購 1 張」，票就只能釋出回候補池，無法交給指定的買家。</div>}
    </div>
  );
}

const REVOKED = (tokenId) => `已取消票券 #${tokenId}，持有人已全額退款；有人候補時票已以原價配給下一位`;

// AI 的理由代碼（特徵=數值）轉成主辦方看得懂的一句話；不讓 reg_delay_sec=691 這種代碼出現在畫面上
const dur = (s) => (s < 120 ? `${Math.max(1, Math.round(s))} 秒` : s < 7200 ? `${Math.round(s / 60)} 分鐘` : `${Math.round(s / 3600)} 小時`);
function reasonText(r) {
  const [k, raw] = r.split("=");
  const v = Number(raw);
  switch (k) {
    case "funder_fanin": return `和其他 ${v - 1} 個帳號由同一個錢包注資`;
    case "reg_delay_sec": return `開放後 ${dur(v)}內就登記`;
    case "wallet_age_hr": return v < 1 ? "錢包建立不到 1 小時" : `錢包只建立了 ${Math.round(v)} 小時`;
    case "funded_exact_price": return "收到的金額剛好是票價加手續費";
    case "gave_away_all": return "把自己的票全部轉給別人";
    case "transfer_discount": return v >= 0.99 ? "以 0 元轉讓" : `轉讓價比原價低 ${Math.round(v * 100)}%`;
    case "sweep_fanin": return `錢轉到一個也收了 ${v} 位登記者款項的錢包`;
    case "layered_funding": return `資金經中間錢包分兩層發給 ${v} 個帳號`;
    case "cluster_size": return `所屬群組共 ${v} 人`;
    case "cluster_reg_spread_sec": return v < 1 ? "群組成員幾乎同時登記" : `群組成員登記時間只相差約 ${dur(v)}`;
    case "release_after_claim_hr": return `領票後 ${Math.round(v)} 小時內就釋出`;
    default: return r;
  }
}
const ruleText = (h) => h.replace(/^R\d+_/, "");

// 同一群組（clusterId）的帳號合併成一張卡：理由通常相同，逐張列出會讓主辦方讀十幾次同一句話
function groupAccounts(accounts) {
  const map = new Map();
  for (const a of accounts) {
    const key = a.clusterSize > 1 ? `c${a.clusterId}` : `s${a.nullifier}`;
    if (!map.has(key)) map.set(key, { key, members: [] });
    map.get(key).members.push(a);
  }
  const groups = [...map.values()].map((g) => {
    const members = [...g.members].sort((x, y) => y.riskScore - x.riskScore);
    const tally = new Map();
    members.forEach((m) => m.explanation && tally.set(m.explanation, (tally.get(m.explanation) || 0) + 1));
    const explanation = [...tally.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || "—";
    // 群組等級看多數成員：12 人福委會混進 1 個人頭，整組不該被標成集團（與關係圖一致）
    const n = { high: 0, medium: 0, low: 0 };
    members.forEach((m) => n[m.level]++);
    const level = ["high", "medium", "low"].reduce((b, k) => (n[k] > n[b] ? k : b), "high");
    return { ...g, members, top: members[0], level, mix: n, explanation, clusterSize: members[0].clusterSize, reviewed: members.filter((m) => m.reviewed).length };
  });
  return groups.sort((x, y) => y.top.riskScore - x.top.riskScore);
}

const PREVIEW = 4;

function RiskGroup({ ev, g, selected, onSelect, ticketOf, canRevoke, reason, setReason, revoke, review, reviewAll, busy }) {
  const many = g.members.length > 1;
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState(many ? null : g.top.nullifier);
  // 有票的排前面：要取消票券時不用展開十幾個未持票的帳號
  const ordered = [...g.members].sort((x, y) => !!ticketOf(y.nullifier) - !!ticketOf(x.nullifier));
  const rows = open || ordered.length <= PREVIEW + 1 ? ordered : ordered.slice(0, PREVIEW);
  const level = g.level;
  const holders = g.members.filter((m) => ticketOf(m.nullifier)).length;
  const mixed = [["high", "高"], ["medium", "中"], ["low", "低"]].filter(([k]) => g.mix[k]);
  const title = many
    ? (mixed.length > 1 ? `同一群組 · ${g.members.length} 個帳號（${mixed.map(([k, t]) => `${g.mix[k]} ${t}`).join("、")}）` : level === "high" ? `疑似同一集團 · ${g.members.length} 個帳號` : `同一群組 · ${g.members.length} 個帳號`)
    : g.clusterSize > 1 ? `群組 ${g.clusterSize} 人中的 1 個帳號` : "個別帳號";
  return (
    <section className={`risk-group ${level}`}>
      <header className="risk-group__head">
        <div className={`score ${level}`}>{g.top.riskScore}</div>
        <div className="risk-group__title">
          <div className="risk-group__line">
            <b>{LEVEL[level]} · {title}</b>
            <span className={`badge ${g.reviewed === g.members.length ? "ok" : ""}`}>
              {many ? `已審查 ${g.reviewed}/${g.members.length}` : g.reviewed ? "已審查" : "未審查"}
            </span>
          </div>
          <p className="risk-group__why">{g.explanation}</p>
          {many && (
            <p className="small muted" style={{ margin: 0 }}>
              分數 {g.members[g.members.length - 1].riskScore}–{g.top.riskScore} · {holders} 個帳號持有票券
            </p>
          )}
        </div>
      </header>

      <ul className="risk-members">
        {rows.map((a) => {
          const t = ticketOf(a.nullifier);
          const isOpen = detail === a.nullifier;
          return (
            <li key={a.nullifier} className={selected === a.wallet ? "on" : ""}>
              <button type="button" className="risk-member" aria-expanded={isOpen}
                onClick={() => { onSelect(a.wallet); setDetail(isOpen ? null : a.nullifier); }}>
                <span className={`mini-score ${a.level}`}>{a.riskScore}</span>
                <span className="who"><code>{a.nullifier.slice(0, 10)}…</code><span className="muted"> · {short(a.wallet)}</span></span>
                <span className="tix">{t ? `票券 #${t.tokenId}` : <span className="muted">未持票</span>}</span>
                <span className={`state ${a.reviewed ? "ok" : ""}`}>{a.reviewed ? "已審查" : "未審查"}</span>
                <span className="chev" aria-hidden>{isOpen ? "▴" : "▾"}</span>
              </button>
              {isOpen && (
                <div className="risk-detail">
                  {many && a.explanation && a.explanation !== g.explanation && <p style={{ margin: "0 0 6px" }}>{a.explanation}</p>}
                  <ScoreBar a={a} />
                  <ul className="small">
                    {a.topReasons.map((r) => <li key={r}>{reasonText(r)}</li>)}
                    {a.ruleHits.length > 0 && <li>符合的規則：{a.ruleHits.map(ruleText).join("、")}</li>}
                  </ul>
                  <div className="row">
                    {!a.reviewed && <button className="btn small ghost" disabled={busy} onClick={() => review(a)}>標記已審查</button>}
                    {t && canRevoke && (
                      <>
                        <select style={{ flex: 1, minWidth: 160 }} value={reason[a.nullifier] || ""}
                          onChange={(e) => setReason((r) => ({ ...r, [a.nullifier]: e.target.value }))}>
                          <option value="">選擇取消原因…</option>
                          {REVOKE_REASONS.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
                        </select>
                        <TxButton className="btn small danger" onClick={() => revoke(a)}>取消票券 #{t.tokenId} 並退款 {mec(ev.zones[t.zone]?.price ?? ev.price)}</TxButton>
                      </>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {many && (g.members.length > PREVIEW + 1 || g.reviewed < g.members.length) && (
        <footer className="risk-group__foot">
          {g.members.length > PREVIEW + 1 ? (
            <button type="button" className="linkish" onClick={() => setOpen((o) => !o)}>
              {open ? "收合" : `顯示其餘 ${g.members.length - PREVIEW} 個帳號`}
            </button>
          ) : <span />}
          {g.reviewed < g.members.length && (
            <button type="button" className="btn small ghost" disabled={busy} onClick={() => reviewAll(g.members)}>
              整組標記已審查（{g.members.length - g.reviewed}）
            </button>
          )}
        </footer>
      )}
    </section>
  );
}

// 紅隊演練的攻擊手法（與 ai/fairticket_ai/redteam.py 的 PROFILES 相同；後端 /v1/demo/sybils 依此建立資金路徑）
const TACTICS = [
  { key: "baseline", label: "共同金主", desc: "1 個金主把「剛好票價」轉給每個人頭，人頭幾乎同時登記。最典型的人頭集團。" },
  { key: "slow_ring", label: "分層注資", desc: "金主先把錢分給 3 個中間錢包，再由中間錢包轉給人頭，金額不固定，想把金主藏在第二層。" },
  { key: "exchange_noise", label: "交易所入金", desc: "每個人頭各自從交易所（這裡是平台錢包）入金、金額不固定，彼此沒有共同金主；中籤後立刻把票釋出。" },
  { key: "sweep_ring", label: "資金回收", desc: "同「交易所入金」，但登記完每個人頭把剩下的錢轉回同一個回收錢包（真實黃牛多在活動後做，這裡當場做）。" },
  { key: "offchain_mules", label: "租真人＋0 元轉票", desc: "像找真人當人頭：各自入金、沒有共同金主；中籤後以 0 元指定轉讓給買家，錢在鏈下收。" },
  { key: "entry_key_sale", label: "賣入場金鑰", desc: "同上，但不轉票，而是把手機的入場金鑰交給買家。鏈上看起來跟一般粉絲完全一樣，用來展示 AI 的盲點。" },
];

// 換手法重測：用這場的票區與規則建一場新的抽選活動（登記立即開始），建好直接到新活動的演練頁。
// 種子照建立活動頁的做法下載成檔案，開獎時在管理頁上傳。
function NewDrillEvent({ ev, meta, disabled }) {
  const { cfg, contract, signer, send, notify, chainNow } = useApp();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  async function create() {
    setBusy(true);
    try {
      const seed = hexlify(crypto.getRandomValues(new Uint8Array(32)));
      const commit = keccak256(seed);
      const t = chainNow();
      const p = {
        mode: 0, maxPerPerson: ev.maxPerPerson, royaltyBps: ev.royaltyBps,
        transferLimit: Math.max(1, ev.transferLimit), // 「0 元轉票」要能指定轉讓
        onePerHolder: ev.onePerHolder, batchSecs: 0,
        regStart: t, regEnd: t + 86400, revealDeadline: t + 86400 + 3600, startTime: t + 8 * 86400,
      };
      const zones = ev.zones.map((z) => ({ price: z.price, supply: z.supply, accessible: false }));
      const rc = await send((c) => c.createEvent(p, zones, commit), { pending: "建立演練活動中…", success: "演練活動已建立" });
      if (!rc) return;
      const created = rc.logs.map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "EventCreated");
      const newId = Number(created.args.eventId);
      const base = (meta?.title || `活動 #${ev.id}`).replace(/（紅隊演練）$/, "");
      const title = `${base}（紅隊演練）`;
      downloadJson(`fairticket-seed-event-${newId}.json`, { app: "FairTicket", eventId: newId, seed, seedCommit: commit, chainId: cfg.chainId, contract: cfg.contract, title });
      try {
        const m = meta || {};
        await putEventMeta(signer, newId, {
          title, description: m.description || "", venue: m.venue || "", organizer_name: m.organizer_name || "", poster_url: m.poster_url || "", notice: m.notice || "",
          ...(m.zones ? { zones: m.zones } : {}),
        });
      } catch (err) {
        notify("error", `活動已上鏈，但活動資訊儲存失敗：${err.message}`, 8000);
      }
      notify("success", `已建立活動 #${newId}，種子檔已下載（開獎時要上傳）`, 6000);
      nav(`/org/${newId}/risk`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="row" style={{ marginTop: 12 }}>
      <button className="btn ghost" disabled={busy || disabled} onClick={create}>{busy ? "建立中…" : "用同樣設定建一場新的演練活動"}</button>
      <span className="small muted">票區、票價、限購照抄，登記立即開始；會下載新的種子檔。</span>
    </div>
  );
}

// 紅隊演練：證明 AI 不是寫死的畫面——現場製造一個新的人頭集團，再重新分析，看 AI 能不能抓到。
// 一場只演練一種手法（混在一起 AI 的分群會互相干擾）；進度存在身分驗證服務，換頁回來還看得到
const AFTER_TEXT = { release: "領票後立刻釋出", gift: "領票後 0 元指定轉讓給買家", claim: "領票" };

function DrillProgress({ drill, ev, txLink }) {
  const t = TACTICS.find((x) => x.key === drill.tactic);
  const head = (
    <>
      已演練「{t?.label || drill.tactic}」：{drill.funder ? <>金主 <code>{short(drill.funder)}</code> → </> : "各自入金 → "}{drill.count} 個人頭
      {drill.collector && <>，回收到 <code>{short(drill.collector)}</code></>}
      {txLink(drill.txs[0]) && <> · <a href={txLink(drill.txs[0])} target="_blank" rel="noreferrer">看其中一筆登記交易 ↗</a></>}
    </>
  );
  let body;
  if (drill.state === "cancelled") body = "活動已取消，人頭不會再有動作。";
  else if (drill.state === "waiting" && ev.status !== "Drawn" && drill.eventStatus !== 4) body = <>開獎後中籤的人頭會自動{AFTER_TEXT[drill.after]}。現在按「重新分析鏈上資料」看的是登記階段的結果；開獎請到<Link to={`/org/${ev.id}`}>活動管理</Link>（本機可以快轉到登記截止）。</>;
  else if (drill.state !== "done") body = <>開獎後人頭處理中（{AFTER_TEXT[drill.after]}）：已完成 {drill.done}／{drill.won || "…"} 個{drill.failed ? `，失敗 ${drill.failed} 個` : ""}。完成前請先不要重新分析，看到的會是做到一半的資料。</>;
  else body = <>開獎後處理完畢：中籤 {drill.won} 個，完成 {drill.done} 個{drill.failed ? <>，<b>失敗 {drill.failed} 個</b>（請看身分驗證服務的日誌）</> : ""}。現在按「重新分析鏈上資料」看開獎後的結果。</>;
  return (
    <div className={`notice small${drill.state === "done" || drill.state === "cancelled" ? "" : " warn"}`} style={{ marginBottom: 0 }}>
      <p style={{ margin: 0 }}>{head}</p>
      <p style={{ margin: "4px 0 0" }}>{body}</p>
    </div>
  );
}

function SybilDrill({ eventId, ev, meta, signer, notify, txLink, disabled, drill, onDrill, onDone }) {
  const [n, setN] = useState(10);
  const [pick, setPick] = useState("baseline");
  const [busy, setBusy] = useState(false);
  const tactic = drill?.tactic || pick; // 演練過就固定同一種手法，只能再加人頭
  const ready = ev.status === "Registering" && ev.mode !== "batch"; // 多票區抽選時人頭都登記第一個票區
  const t = TACTICS.find((x) => x.key === tactic);
  async function run() {
    setBusy(true);
    notify("pending", `紅隊演練（${t.label}）：建立 ${n} 個人頭錢包，轉帳並登記中…`, 0);
    try {
      const r = await runSybilDrill(signer, eventId, n, tactic);
      onDrill(r.drill);
      notify("success", `${r.wallets.length} 個人頭已登記成功（合約擋不下來），AI 重新分析中…`, 5000);
      await onDone();
    } catch (e) {
      notify("error", explainError(e), 6000);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card drill">
      <h2>紅隊演練：現場製造人頭集團</h2>
      <p className="hint" style={{ marginTop: 0 }}>
        按下後系統當場用真的交易建立一批人頭錢包並登記。每個人頭都是不同的模擬 ME ID（等同向真人租身分），
        合約的「一人一票」擋不下來，接著看 AI 能不能只從鏈上的資金關係把他們抓出來。開獎後中籤的人頭會自動領票，你就可以在這裡取消他們的票。
        現場無法快轉時間，「提早幾天養錢包、分散登記時間」要用指令版重播（<code>npm run attack</code>）。
      </p>
      {ready && (
        <>
          <p className="small" style={{ marginTop: 0 }}><b>{t.label}：</b>{t.desc}</p>
          <div className="row">
            <select value={tactic} onChange={(e) => setPick(e.target.value)} disabled={!!drill} aria-label="攻擊手法" style={{ width: "auto" }}>
              {TACTICS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
            </select>
            <select value={n} onChange={(e) => setN(Number(e.target.value))} aria-label="人頭數量" style={{ width: "auto" }}>
              {[5, 10, 15].map((x) => <option key={x} value={x}>{x} 個人頭</option>)}
            </select>
            <button className="btn danger" disabled={busy || disabled} onClick={run}>{busy ? "演練中…（約 10–60 秒）" : drill ? "再加一批人頭" : "開始演練"}</button>
          </div>
          {drill && <p className="small muted">同一場只演練一種手法，不同手法的人頭混在一起，AI 的分群會互相干擾。要試別的手法請建一場新的演練活動。</p>}
        </>
      )}
      {!ready && !drill && (
        <p className="notice small" style={{ margin: 0 }}>需要「登記中」的抽選活動（多票區時人頭都登記第一個票區）。可以按下面的按鈕用這場的設定建一場新的演練活動。</p>
      )}
      {drill && <DrillProgress drill={drill} ev={ev} txLink={txLink} />}
      <NewDrillEvent ev={ev} meta={meta} disabled={busy || disabled} />
    </div>
  );
}
