// 群組關係圖（資金追蹤風格）：每個群組一個框，框內由左到右＝上游金主 → 資金來源 → 登記者 → 回收錢包。
// 連線有箭頭與「筆數 · 金額」標籤，光點沿箭頭流動＝錢的方向；節點會輕微浮動、可拖曳（放開後彈回）。
// 點框聚焦單一群組（其他淡化、顯示全部標籤）；滑過節點顯示完整地址與進出筆數。
// 位置在 requestAnimationFrame 裡直接改 DOM（不經過 React 重繪）。
import { useEffect, useMemo, useRef, useState } from "react";

const W = 760;
const GAP = 14;
const HEAD = 28;
const ROW = 36;
const MAX_ROWS = 9;
const SUB = 46;
const LV = { high: 2, medium: 1, low: 0 };
const LV_NAME = ["低風險群組", "中風險群組", "疑似集團"];
const LV_CLASS = ["low", "medium", "high"];
const FLOW = new Set(["funding", "sweep", "transfer"]);
const ROLE = ["上游金主", "資金來源", "登記者", "回收錢包"];
const LABEL_EDGES = 6;

const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const fmt = (x) => (x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toFixed(3) : x > 0 ? x.toPrecision(2) : "0");

function build(graph) {
  const nodes = graph.nodes;
  const idx = new Map(nodes.map((n, i) => [n.id, i]));
  const edges = graph.edges
    .map((e) => {
      const from = idx.get(e.source), to = idx.get(e.target);
      if (from == null || to == null) return null;
      return { from, to, kind: e.kind || "funding", count: e.count || 1, amount: e.amount || 0 };
    })
    .filter(Boolean);

  // 進出筆數與金額
  const io = nodes.map(() => ({ inN: 0, outN: 0, inAmt: 0, outAmt: 0 }));
  for (const e of edges) {
    if (!FLOW.has(e.kind)) continue;
    io[e.from].outN += e.count; io[e.from].outAmt += e.amount;
    io[e.to].inN += e.count; io[e.to].inAmt += e.amount;
  }
  // 欄位：0 上游金主、1 資金來源、2 登記者、3 回收錢包
  const col = nodes.map((n, i) => {
    if (n.type !== "funder") return 2;
    const outs = edges.filter((e) => e.from === i && e.kind === "funding");
    if (outs.some((e) => nodes[e.to].type !== "funder")) return 1;
    if (edges.some((e) => e.to === i && e.kind === "sweep")) return 3;
    return outs.length ? 0 : 1;
  });

  const byC = new Map();
  nodes.forEach((n, i) => {
    if (!byC.has(n.clusterId)) byC.set(n.clusterId, []);
    byC.get(n.clusterId).push(i);
  });
  const clusters = [...byC.entries()]
    .map(([id, members]) => {
      const regs = members.filter((i) => nodes[i].type === "registrant");
      const c = {
        id, members, regs: regs.length,
        max: Math.max(0, ...regs.map((i) => nodes[i].riskScore || 0)),
        lv: Math.max(0, ...regs.map((i) => LV[nodes[i].level] || 0)),
      };
      const cols = new Map();
      for (const i of members) {
        if (!cols.has(col[i])) cols.set(col[i], []);
        cols.get(col[i]).push(i);
      }
      for (const list of cols.values()) {
        list.sort((a, b) => (nodes[b].riskScore || 0) - (nodes[a].riskScore || 0) || io[b].outN - io[a].outN);
      }
      c.cols = [...cols.entries()].sort((a, b) => a[0] - b[0]).map(([k, list]) => ({ k, list, subs: Math.ceil(list.length / MAX_ROWS) }));
      c.rows = Math.max(...c.cols.map((x) => Math.min(x.list.length, MAX_ROWS)));
      c.minW = Math.max(150, c.cols.reduce((s, x) => s + 120 + (x.subs - 1) * SUB, 0) + 40);
      c.h = HEAD + c.rows * ROW + 26;
      return c;
    })
    .sort((a, b) => b.lv - a.lv || b.max - a.max || b.members.length - a.members.length);

  // 逐列擺放，每列拉寬填滿
  const rows = [];
  let row = [], used = 0;
  for (const c of clusters) {
    const w = Math.min(W, c.minW);
    if (row.length && used + GAP + w > W) { rows.push(row); row = []; used = 0; }
    c.w = w;
    used += (row.length ? GAP : 0) + w;
    row.push(c);
  }
  if (row.length) rows.push(row);
  let y = 0;
  for (const r of rows) {
    const h = Math.max(...r.map((c) => c.h));
    const scale = (W - GAP * (r.length - 1)) / r.reduce((s, c) => s + c.w, 0);
    let x = 0;
    for (const c of r) {
      c.w = Math.floor(c.w * scale);
      Object.assign(c, { x, y, h });
      x += c.w + GAP;
    }
    y += h + GAP;
  }

  // 目標位置：欄位平均分布在框寬，欄內由上往下，超過 MAX_ROWS 再分子欄
  const of = new Array(nodes.length);
  const target = new Array(nodes.length);
  for (const c of clusters) {
    const K = c.cols.length;
    c.cols.forEach((cc, ci) => {
      const cx = c.x + (c.w * (ci + 0.5)) / K;
      cc.list.forEach((i, j) => {
        const sub = Math.floor(j / MAX_ROWS), r = j % MAX_ROWS;
        const inSub = Math.min(cc.list.length - sub * MAX_ROWS, MAX_ROWS);
        const top = c.y + HEAD + (c.h - HEAD - 8 - inSub * ROW) / 2 + ROW / 2;
        of[i] = c;
        target[i] = { x: cx + (sub - (cc.subs - 1) / 2) * SUB, y: top + r * ROW };
      });
    });
  }
  let seed = 11;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const p = target.map((t) => ({ x: t.x, y: t.y, vx: 0, vy: 0, ph: rand() * 20 }));
  edges.forEach((e) => (e.ph = Math.abs(rand())));
  // 欄內節點多時不畫地址與進出筆數（會互相重疊），改由滑過的提示框顯示
  const crowded = new Array(nodes.length).fill(false);
  clusters.forEach((c) => c.cols.forEach((cc) => cc.list.length > 4 && cc.list.forEach((i) => (crowded[i] = true))));
  return { nodes, clusters, of, col, io, crowded, target, p, edges, H: Math.max(y - GAP, 60), drag: -1 };
}

function step(S, t, float) {
  const { p, target } = S;
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (i === S.drag) { n.vx = n.vy = 0; continue; }
    n.vx += (target[i].x - n.x) * 0.06;
    n.vy += (target[i].y - n.y) * 0.06;
    if (float) {
      n.vx += Math.sin(t / 900 + n.ph) * 0.09;
      n.vy += Math.cos(t / 1150 + n.ph * 1.3) * 0.09;
    }
    n.vx *= 0.78; n.vy *= 0.78;
    n.x += n.vx; n.y += n.vy;
  }
}

const NODE_R = (S, i) => (S.nodes[i].type === "funder" ? 11 : 10);

function geom(S, e) {
  const a = S.p[e.from], b = S.p[e.to];
  const dx = b.x - a.x, dy = b.y - a.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  const ra = NODE_R(S, e.from) + 1, rb = NODE_R(S, e.to) + 4;
  return { x1: a.x + (dx / d) * ra, y1: a.y + (dy / d) * ra, x2: b.x - (dx / d) * rb, y2: b.y - (dy / d) * rb, dx, dy };
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export default function RiskGraph({ graph, selected, onSelect }) {
  const S = useMemo(() => build(graph), [graph]);
  const [focus, setFocus] = useState(null);
  const [tip, setTip] = useState(null);
  const wrapRef = useRef(null);
  const svgRef = useRef(null);
  const nodeEls = useRef([]);
  const lineEls = useRef([]);
  const dotEls = useRef([]);
  const labelEls = useRef([]);
  const still = useMemo(reducedMotion, []);

  useEffect(() => {
    if (!selected) return;
    const i = S.nodes.findIndex((n) => n.id === selected);
    if (i >= 0) setFocus(S.of[i].id);
  }, [selected, S]);

  useEffect(() => {
    let raf = 0, visible = true;
    const obs = typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible && !raf) raf = requestAnimationFrame(frame); })
      : null;
    if (obs && svgRef.current) obs.observe(svgRef.current);
    function frame(t) {
      raf = 0;
      if (!visible) return;
      step(S, t, !still);
      const { p, edges } = S;
      for (let i = 0; i < p.length; i++) nodeEls.current[i]?.setAttribute("transform", `translate(${p[i].x.toFixed(1)},${p[i].y.toFixed(1)})`);
      edges.forEach((e, k) => {
        const g = geom(S, e);
        const l = lineEls.current[k];
        if (l) {
          l.setAttribute("x1", g.x1.toFixed(1)); l.setAttribute("y1", g.y1.toFixed(1));
          l.setAttribute("x2", g.x2.toFixed(1)); l.setAttribute("y2", g.y2.toFixed(1));
        }
        const d = dotEls.current[k];
        if (d) {
          const u = (t / 1800 + e.ph) % 1;
          d.setAttribute("cx", (g.x1 + (g.x2 - g.x1) * u).toFixed(1));
          d.setAttribute("cy", (g.y1 + (g.y2 - g.y1) * u).toFixed(1));
          d.setAttribute("opacity", Math.min(1, Math.sin(Math.PI * u) * 1.6).toFixed(2));
        }
        const lb = labelEls.current[k];
        if (lb) {
          let ang = (Math.atan2(g.dy, g.dx) * 180) / Math.PI;
          if (ang > 90) ang -= 180;
          if (ang < -90) ang += 180;
          lb.setAttribute("transform", `translate(${((g.x1 + g.x2) / 2).toFixed(1)},${((g.y1 + g.y2) / 2).toFixed(1)}) rotate(${ang.toFixed(1)})`);
        }
      });
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); obs?.disconnect(); };
  }, [S, still]);

  function toSvg(e) {
    const svg = svgRef.current;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    return pt.matrixTransform(svg.getScreenCTM().inverse());
  }
  function onMove(e) {
    if (S.drag < 0) return;
    const { x, y } = toSvg(e);
    const c = S.of[S.drag];
    S.p[S.drag].x = Math.min(c.x + c.w - 10, Math.max(c.x + 10, x));
    S.p[S.drag].y = Math.min(c.y + c.h - 10, Math.max(c.y + HEAD, y));
  }
  const endDrag = () => { S.drag = -1; };
  function showTip(e, i) {
    const box = wrapRef.current.getBoundingClientRect();
    setTip({ i, x: e.clientX - box.left, y: e.clientY - box.top });
  }

  if (!graph.nodes.length) return <p className="muted small">沒有 2 人以上的群組。</p>;
  const dim = (c) => (focus != null && c.id !== focus ? " dim" : "");
  const focused = S.clusters.find((c) => c.id === focus);
  const edgeCount = new Map();
  S.edges.forEach((e) => edgeCount.set(S.of[e.from], (edgeCount.get(S.of[e.from]) || 0) + 1));
  const showLabel = (e) => e.kind !== "same_amount" && (focus === S.of[e.from].id || (edgeCount.get(S.of[e.from]) || 0) <= LABEL_EDGES);
  const t = tip && S.nodes[tip.i];

  return (
    <div className="rg" ref={wrapRef}>
      <div className="rg-scroll">
        <svg ref={svgRef} className="graph rg-svg" viewBox={`0 0 ${W} ${S.H}`} role="img" aria-label="帳號資金關係圖"
          onPointerMove={onMove} onPointerUp={endDrag} onPointerLeave={endDrag}>
          <defs>
            {["funding", "sweep", "transfer"].map((k) => (
              <marker key={k} id={`rg-arrow-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`rg-arrow ${k}`} />
              </marker>
            ))}
          </defs>
          {S.clusters.map((c) => (
            <g key={c.id} className={`rg-box ${LV_CLASS[c.lv]}${dim(c)}${focus === c.id ? " on" : ""}`}
              onClick={() => setFocus(focus === c.id ? null : c.id)}>
              <rect x={c.x + 0.5} y={c.y + 0.5} width={c.w - 1} height={c.h - 1} rx="12" />
              <text x={c.x + 12} y={c.y + 18} className="rg-box-title">
                {LV_NAME[c.lv]} · {c.regs} 人{c.max ? ` · 最高 ${c.max} 分` : ""}
              </text>
              {c.cols.length > 1 && c.cols.map((cc, ci) => (
                <text key={cc.k} x={c.x + (c.w * (ci + 0.5)) / c.cols.length} y={c.y + c.h - 8} className="rg-col" textAnchor="middle">{ROLE[cc.k]}</text>
              ))}
            </g>
          ))}
          {S.edges.map((e, k) => {
            const g = geom(S, e);
            return (
              <line key={k} ref={(el) => (lineEls.current[k] = el)} className={`rg-edge ${e.kind}${dim(S.of[e.from])}`}
                x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} markerEnd={FLOW.has(e.kind) ? `url(#rg-arrow-${e.kind})` : undefined}>
                <title>{e.kind === "same_amount" ? "同一時段收到幾乎相同的金額" : `${e.count} 筆 · ${fmt(e.amount)} MEC`}</title>
              </line>
            );
          })}
          {!still && S.edges.map((e, k) => FLOW.has(e.kind) && (
            <circle key={k} ref={(el) => (dotEls.current[k] = el)} r="2.8" className={`rg-dot ${e.kind}${dim(S.of[e.from])}`} opacity="0" />
          ))}
          {S.edges.map((e, k) => showLabel(e) && (
            <text key={k} ref={(el) => (labelEls.current[k] = el)} className={`rg-elabel${dim(S.of[e.from])}`} textAnchor="middle" dy="-4">
              {e.kind === "transfer" ? "轉讓" : `${e.count} 筆`} · {fmt(e.amount)} MEC
            </text>
          ))}
          {S.nodes.map((n, i) => {
            const io = S.io[i];
            return (
              <g key={n.id} ref={(el) => (nodeEls.current[i] = el)} transform={`translate(${S.p[i].x},${S.p[i].y})`}
                className={`rg-node${dim(S.of[i])}${selected === n.id ? " sel" : ""}`}
                onPointerDown={(e) => { e.stopPropagation(); S.drag = i; }}
                onPointerEnter={(e) => showTip(e, i)} onPointerLeave={() => setTip(null)}
                onClick={(e) => { e.stopPropagation(); setFocus(S.of[i].id); if (n.type !== "funder") onSelect?.(n.id); }}>
                {n.type === "funder" ? (
                  <>
                    {!S.crowded[i] && <text y="-16" className="rg-io" textAnchor="middle">出 {io.outN} · 入 {io.inN}</text>}
                    <circle r="11" className={`rg-funder c${S.col[i]}`} />
                    <path d="M-5,-2 h10 v6 h-10 z M-5,-2 l2,-3 h6 l2,3" className="rg-wallet" />
                    {!S.crowded[i] && <text y="22" className="rg-addr" textAnchor="middle">{short(n.id)}</text>}
                  </>
                ) : (
                  <>
                    {n.level === "high" && <circle r="14" className="rg-pulse" />}
                    <circle r={selected === n.id ? 12 : 10} className={`rg-reg ${n.level}`} />
                    <text y="3.5" className="rg-score" textAnchor="middle">{n.riskScore}</text>
                  </>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {t && (
        <div className="rg-tip" style={{ left: Math.min(tip.x + 14, (wrapRef.current?.clientWidth || 400) - 250), top: tip.y + 14 }}>
          <b>{t.type === "funder" ? ROLE[S.col[tip.i]] : `登記者 · 風險 ${t.riskScore}`}</b>
          <code>{t.id}</code>
          <span>出 {S.io[tip.i].outN} 筆（{fmt(S.io[tip.i].outAmt)} MEC） · 入 {S.io[tip.i].inN} 筆（{fmt(S.io[tip.i].inAmt)} MEC）</span>
        </div>
      )}
      <div className="rg-legend small">
        <span><i className="dot high" />高風險</span>
        <span><i className="dot medium" />中風險</span>
        <span><i className="dot low" />低風險</span>
        <span><i className="sq" />錢包（資金來源／回收）</span>
        <span><i className="ln funding" />注資</span>
        <span><i className="ln sweep" />資金回收</span>
        <span><i className="ln transfer" />票券轉讓</span>
        <span><i className="ln dash" />同額同時注資</span>
        {focused ? (
          <button type="button" className="linkish" onClick={() => setFocus(null)}>顯示全部群組</button>
        ) : (
          <span className="muted">點框聚焦群組、滑過看地址、可拖曳</span>
        )}
      </div>
    </div>
  );
}
