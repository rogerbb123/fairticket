// AI 偵測的視覺化：分數組成（每個帳號）、分數分布（整場）、方法比較（模擬評估）
import { useState } from "react";
import evalData from "../data/ai-eval.json";

const W_IF = 40, W_CL = 40, W_RU = 20; // 與 ai/fairticket_ai/models.py 的 WEIGHTS 相同（換算成 100 分）

// ── 分數組成：三色堆疊長條 ─────────────────────────────────────
export function ScoreBar({ a }) {
  const parts = [
    { k: "if", label: "孤立森林", raw: a.components.iforest, v: W_IF * a.components.iforest, max: W_IF },
    { k: "cl", label: "群組關係", raw: a.components.cluster, v: W_CL * a.components.cluster, max: W_CL },
    { k: "ru", label: "規則", raw: a.components.rules, v: W_RU * a.components.rules, max: W_RU },
  ];
  const sum = Math.round(parts.reduce((s, p) => s + p.v, 0));
  const clusterOnly = Math.round(100 * a.components.cluster);
  const final = a.riskScore;
  let note = `加權合成 ${sum} 分`;
  if (final > sum + 1 && Math.abs(final - clusterOnly) <= 1) note = `加權合成 ${sum} 分；群組證據很強，直接採用群組分數 ${clusterOnly}`;
  else if (final < sum - 1) note = `加權合成 ${sum} 分；沒有 3 人以上的群組證據，最高只到中風險（${final}）`;
  return (
    <div className="sbar">
      <div className="sbar-track" role="img" aria-label={`風險 ${final} 分：${parts.map((p) => `${p.label} ${Math.round(p.v)}`).join("、")}`}>
        {parts.map((p) => p.v > 0.5 && <span key={p.k} className={`sbar-seg ${p.k}`} style={{ width: `${p.v}%` }} />)}
        <i className="sbar-mark" style={{ left: `${final}%` }}><b>{final}</b></i>
        <i className="sbar-th" style={{ left: "50%" }} />
        <i className="sbar-th" style={{ left: "80%" }} />
      </div>
      <div className="sbar-legend">
        {parts.map((p) => (
          <span key={p.k}><i className={`sw ${p.k}`} />{p.label} {Math.round(p.v)}/{p.max}</span>
        ))}
      </div>
      <p className="sbar-note">{note}</p>
    </div>
  );
}

// ── 分數分布：直方圖，個人與群組成員分色，標出 50／80 門檻 ─────
export function ScoreHistogram({ accounts }) {
  const BIN = 5, N = 100 / BIN;
  const bins = Array.from({ length: N }, () => ({ solo: 0, group: 0 }));
  for (const a of accounts) {
    const b = Math.min(N - 1, Math.floor(a.riskScore / BIN));
    bins[b][a.clusterSize >= 3 ? "group" : "solo"]++;
  }
  const max = Math.max(1, ...bins.map((b) => b.solo + b.group));
  const VW = 680, VH = 210, L = 30, R = 8, T = 22, B = 26;
  const pw = VW - L - R, ph = VH - T - B, bw = pw / N;
  const h = (n) => (Math.sqrt(n) / Math.sqrt(max)) * ph; // 平方根刻度：少數高分帳號也看得見
  const x = (score) => L + (score / 100) * pw;
  return (
    <div className="hist">
      <svg viewBox={`0 0 ${VW} ${VH}`} role="img" aria-label="風險分數分布圖">
        <rect x={x(50)} y={T} width={x(80) - x(50)} height={ph} className="hist-zone medium" />
        <rect x={x(80)} y={T} width={x(100) - x(80)} height={ph} className="hist-zone high" />
        <text x={x(65)} y={T - 8} textAnchor="middle" className="hist-zlabel medium">中風險 50–79</text>
        <text x={x(90)} y={T - 8} textAnchor="middle" className="hist-zlabel high">高風險 80+</text>
        {bins.map((b, i) => {
          const tot = b.solo + b.group;
          if (!tot) return null;
          const hs = h(tot), hg = tot ? (hs * b.group) / tot : 0;
          const bx = L + i * bw + 2, w = bw - 4, base = T + ph;
          return (
            <g key={i} className="hist-bar" style={{ animationDelay: `${i * 30}ms` }}>
              {b.solo > 0 && <rect x={bx} y={base - hs} width={w} height={Math.max(0, hs - hg)} rx="3" className="solo" />}
              {hg > 0 && <rect x={bx} y={base - hg} width={w} height={hg} rx="3" className="group" />}
              <text x={bx + w / 2} y={base - hs - 4} textAnchor="middle" className="hist-n">{tot}</text>
              <title>{`${i * BIN}–${i * BIN + BIN - 1} 分：${tot} 個帳號（群組成員 ${b.group}）`}</title>
            </g>
          );
        })}
        <line x1={L} x2={VW - R} y1={T + ph} y2={T + ph} className="hist-axis" />
        {[0, 20, 40, 60, 80, 100].map((s) => (
          <text key={s} x={x(s)} y={VH - 8} textAnchor="middle" className="hist-tick">{s}</text>
        ))}
      </svg>
      <div className="rg-legend small">
        <span><i className="sw solo" />個人或 2 人小群組</span>
        <span><i className="sw group" />3 人以上群組的成員</span>
        <span className="muted">高度為平方根刻度，柱上數字為帳號數</span>
      </div>
    </div>
  );
}

// ── 方法比較：模擬評估的精確率／召回率／F1 ─────────────────────
const ROLE_NAME = { club: "社團", friends: "朋友", company: "公司福委會", solo: "熱血單人粉絲", normal: "一般粉絲" };
const METRICS = [["precision", "精確率", "標出來的人裡，真的是人頭的比例"], ["recall", "召回率", "所有人頭中，被抓到的比例"], ["f1", "F1", "兩者的綜合"]];

export function ModelEval() {
  const modes = Object.entries(evalData.modes || {});
  const [mode, setMode] = useState(modes[0]?.[0]);
  if (!modes.length) return null;
  const m = evalData.modes[mode];
  const fp = Object.entries(m.falsePositiveGroups || {});
  const best = Math.max(...m.methods.map((x) => x.f1));
  return (
    <div className="card">
      <div className="row between" style={{ alignItems: "flex-start" }}>
        <div>
          <h2>這個 AI 準不準？</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            {evalData.scenario}，換 {m.seeds} 組隨機情境的平均。比較只用單一方法與三者合成（80 分以上算抓到）。
          </p>
        </div>
        {modes.length > 1 && (
          <div className="segmented" role="tablist" aria-label="售票方式">
            {modes.map(([k, v]) => (
              <button key={k} type="button" role="tab" aria-selected={mode === k} className={mode === k ? "on" : ""} onClick={() => setMode(k)}>{v.label}</button>
            ))}
          </div>
        )}
      </div>
      <div className="meval" key={mode}>
        <div className="meval-head">
          <span />
          {METRICS.map(([k, l, d]) => <span key={k} title={d}>{l}</span>)}
        </div>
        {m.methods.map((x) => (
          <div key={x.name} className={`meval-row${x.f1 === best && x.name === "三者合成" ? " best" : ""}`}>
            <b>{x.name}</b>
            {METRICS.map(([k]) => (
              <div key={k} className="meval-cell">
                <div className="meval-track"><span className={k} style={{ width: `${Math.round(x[k] * 100)}%` }} /></div>
                <span className="meval-v">{Math.round(x[k] * 100)}%<small>最差 {Math.round(x[`min_${k}`] * 100)}%</small></span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {mode === "batch" && <p className="hint">分批搶購時大家同時下單，「秒登記」不再可疑，規則與孤立森林會關掉時間訊號，主要靠群組關係圖。</p>}
      {fp.length > 0 && (
        <div className="meval-fp">
          <span className="small muted">容易誤判的正常群體（第 1 組情境）：</span>
          {fp.map(([k, v]) => (
            <span key={k} className={`badge ${v.high ? "bad" : v.medium ? "warn" : "ok"}`}>
              {ROLE_NAME[k] || k} {v.total} 人 · 高風險 {v.high}{v.medium ? ` · 中風險 ${v.medium}` : ""}
            </span>
          ))}
        </div>
      )}
      <p className="hint">{evalData.note}（{evalData.generated} 以 <code>python -m fairticket_ai.evaluate --mode both --seeds 5 --json</code> 產生）。紅隊測試（<code>python -m fairticket_ai.redteam</code>）中，多層注資、資金回收的集團只進中風險（審核名單、不判高風險）；交易所入金、找真人當人頭（0 元轉讓或賣入場金鑰）抓不到。</p>
    </div>
  );
}
