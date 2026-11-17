// O4 AI 風險儀表板：分數排行、群組關係圖、中文說明；人工審查後才可取消票券（AI-2～AI-4、AD-1）
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta, getRisk, markReviewed, recomputeRisk, runSybilDrill } from "../lib/api";
import { loadEvent, loadTickets, short } from "../lib/chain";
import { REVOKE_REASONS } from "../lib/config";
import { explainError } from "../lib/errors";
import { ErrorBox, Loading, NeedAccount } from "../components/ui";
import RiskGraph from "../components/RiskGraph";
import PostCheck from "../components/PostCheck";
import { ModelEval, ScoreBar, ScoreHistogram } from "../components/RiskCharts";

const LEVEL = { high: "高風險", medium: "中風險", low: "低風險" };

export default function OrgRisk() {
  return (
    <div className="page">
      <NeedAccount text="請先在右上角選擇主辦方帳號">
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { id } = useParams();
  const { cfg, contract, signer, address, notify, send, txLink } = useApp();
  const now = useNow();
  const [risk, setRisk] = useState(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("flagged");
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState({});

  const { data, error, loading } = useLoad(async () => {
    const [ev, meta, tickets] = await Promise.all([loadEvent(contract, id), getEventMeta(id), loadTickets(contract)]);
    return { ev, meta, tickets: tickets.filter((t) => t.eventId === Number(id) && !t.inPool) };
  }, [id]);

  async function load(fn) {
    setBusy(true);
    try {
      setRisk(await fn(signer, id));
    } catch (e) {
      notify("error", explainError(e), 6000);
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  const { ev, meta, tickets } = data;
  if (ev.organizer.toLowerCase() !== address.toLowerCase()) return <div className="notice bad">只有這場活動的主辦方可以查看風險分數。</div>;

  const accounts = risk?.accounts || [];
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
    const rc = await send((c) => c.revokeTicket(t.tokenId, code), { pending: "取消票券中…", success: "已取消，持有人已全額退款" });
    if (rc) await markReviewed(signer, id, a.nullifier, true).catch(() => {});
  }

  return (
    <>
      <p className="small"><Link to={`/org/${id}`}>← {meta?.title || `活動 #${id}`}</Link></p>
      <h1>AI 黃牛偵測</h1>
      <p className="muted small">分析鏈上的資金來源、登記時間與轉讓關係，找出「看起來是不同人、行為卻像同一個集團」的帳號。AI 只負責標記與解釋，是否取消票券由你決定。分數只有你看得到，不會公開或上鏈。</p>

      <div className="row" style={{ marginBottom: 12 }}>
        <button className="btn" disabled={busy} onClick={() => load(getRisk)}>{busy ? "處理中…" : risk ? "重新載入" : "簽章並查看分數"}</button>
        <button className="btn ghost" disabled={busy} onClick={() => load(recomputeRisk)}>重新分析鏈上資料</button>
      </div>

      {risk && !risk.computed && <div className="notice">這場活動還沒分析過，請按「重新分析鏈上資料」。</div>}

      {cfg?.demoTools && (
        <SybilDrill eventId={Number(id)} ev={ev} signer={signer} notify={notify} txLink={txLink} disabled={busy}
          onDone={() => load(recomputeRisk)} />
      )}

      {accounts.length > 0 && (
        <>
          <div className="stats" style={{ marginBottom: 12 }}>
            <div className="stat"><div className="k">分析帳號</div><div className="v">{accounts.length}</div></div>
            <div className="stat"><div className="k">高風險</div><div className="v" style={{ color: "var(--bad)" }}>{counts.high}</div></div>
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
            <RiskGroup key={g.key} g={g} selected={selected} onSelect={setSelected} ticketOf={ticketOf}
              canRevoke={ev.status === "Drawn" && now < ev.startTime} reason={reason} setReason={setReason} revoke={revoke}
              review={review} reviewAll={reviewAll} busy={busy} />
          ))}
          {ev.status === "Drawn" && now >= ev.startTime && <p className="hint">活動已開始，不能再取消票券（避免持票人到了現場才被取消）。有疑慮的票請由驗票人員在現場處理。</p>}
          <p className="hint">分數為模擬資料上調整的模型輸出，可能誤判正常的團體行為（例如社團幹部統一儲值、公司福委會補助）。請在取消前人工確認。</p>
        </>
      )}
      <ModelEval />
      <PostCheck eventId={Number(id)} />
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
    <div className="card">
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
    return { ...g, members, top: members[0], explanation, clusterSize: members[0].clusterSize, reviewed: members.filter((m) => m.reviewed).length };
  });
  return groups.sort((x, y) => y.top.riskScore - x.top.riskScore);
}

const PREVIEW = 4;

function RiskGroup({ g, selected, onSelect, ticketOf, canRevoke, reason, setReason, revoke, review, reviewAll, busy }) {
  const many = g.members.length > 1;
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState(many ? null : g.top.nullifier);
  const rows = open || g.members.length <= PREVIEW + 1 ? g.members : g.members.slice(0, PREVIEW);
  const level = g.top.level;
  const holders = g.members.filter((m) => ticketOf(m.nullifier)).length;
  const title = many ? `疑似同一集團 · ${g.members.length} 個帳號` : g.clusterSize > 1 ? `群組 ${g.clusterSize} 人中的 1 個帳號` : "個別帳號";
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
                    {a.topReasons.map((r) => <li key={r}><code>{r}</code></li>)}
                    {a.ruleHits.length > 0 && <li>命中規則：{a.ruleHits.join("、")}</li>}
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
                        <button className="btn small danger" onClick={() => revoke(a)}>取消票券 #{t.tokenId} 並退款</button>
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

// 紅隊演練：證明 AI 不是寫死的畫面——現場製造一個新的人頭集團，再重新分析，看 AI 能不能抓到
function SybilDrill({ eventId, ev, signer, notify, txLink, disabled, onDone }) {
  const [n, setN] = useState(10);
  const [tactic, setTactic] = useState("baseline");
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState(null);
  const ready = ev.status === "Registering" && ev.mode !== "batch";
  const t = TACTICS.find((x) => x.key === tactic);
  async function run() {
    setBusy(true);
    notify("pending", `紅隊演練（${t.label}）：建立 ${n} 個人頭錢包，轉帳並登記中…`, 0);
    try {
      const r = await runSybilDrill(signer, eventId, n, tactic);
      setLast({ ...r, label: t.label });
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
      {ready ? (
        <>
          <p className="small" style={{ marginTop: 0 }}><b>{t.label}：</b>{t.desc}</p>
          <div className="row">
            <select value={tactic} onChange={(e) => setTactic(e.target.value)} aria-label="攻擊手法" style={{ width: "auto" }}>
              {TACTICS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
            </select>
            <select value={n} onChange={(e) => setN(Number(e.target.value))} aria-label="人頭數量" style={{ width: "auto" }}>
              {[5, 10, 15].map((x) => <option key={x} value={x}>{x} 個人頭</option>)}
            </select>
            <button className="btn danger" disabled={busy || disabled} onClick={run}>{busy ? "演練中…（約 10–60 秒）" : "開始演練"}</button>
          </div>
        </>
      ) : (
        <p className="notice small" style={{ margin: 0 }}>需要「登記中」的單一票區抽選活動。本機 demo 請到活動 #2；體驗模式可以自己建一場抽選活動。</p>
      )}
      {last && (
        <p className="small" style={{ marginBottom: 0 }}>
          上次演練（{last.label}）：{last.funder ? <>金主 <code>{short(last.funder)}</code> → </> : "各自入金 → "}{last.wallets.length} 個人頭
          {last.collector && <>，回收到 <code>{short(last.collector)}</code></>}
          {txLink(last.txs[0]) && <> · <a href={txLink(last.txs[0])} target="_blank" rel="noreferrer">看其中一筆登記交易 ↗</a></>}
          。往下看關係圖，看 AI 有沒有把他們框起來。
        </p>
      )}
    </div>
  );
}
