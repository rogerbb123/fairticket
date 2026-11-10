// 群組關係圖：簡單的力導向配置（節點數小，直接在瀏覽器計算）
import { useMemo } from "react";

const W = 680;
const H = 420;

function layout(nodes, edges) {
  const idx = new Map(nodes.map((n, i) => [n.id, i]));
  // 依群組分區放初始位置，讓不同群組分開
  const clusters = [...new Set(nodes.map((n) => n.clusterId))];
  const centers = new Map(clusters.map((c, i) => {
    const a = (2 * Math.PI * i) / Math.max(clusters.length, 1);
    const r = clusters.length > 1 ? Math.min(W, H) * 0.28 : 0;
    return [c, [W / 2 + r * Math.cos(a), H / 2 + r * Math.sin(a)]];
  }));
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const p = nodes.map((n) => {
    const [cx, cy] = centers.get(n.clusterId);
    return { x: cx + rand() * 60, y: cy + rand() * 60, vx: 0, vy: 0 };
  });
  const links = edges.map((e) => [idx.get(e.source), idx.get(e.target)]).filter(([a, b]) => a != null && b != null);
  for (let it = 0; it < 300; it++) {
    for (let i = 0; i < p.length; i++) {
      for (let j = i + 1; j < p.length; j++) {
        const dx = p[i].x - p[j].x, dy = p[i].y - p[j].y;
        const d2 = Math.max(dx * dx + dy * dy, 25);
        const f = 900 / d2;
        p[i].vx += dx * f * 0.02; p[i].vy += dy * f * 0.02;
        p[j].vx -= dx * f * 0.02; p[j].vy -= dy * f * 0.02;
      }
    }
    for (const [a, b] of links) {
      const dx = p[b].x - p[a].x, dy = p[b].y - p[a].y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - 34) * 0.02;
      p[a].vx += (dx / d) * f; p[a].vy += (dy / d) * f;
      p[b].vx -= (dx / d) * f; p[b].vy -= (dy / d) * f;
    }
    nodes.forEach((n, i) => {
      const [cx, cy] = centers.get(n.clusterId);
      p[i].vx += (cx - p[i].x) * 0.005; p[i].vy += (cy - p[i].y) * 0.005;
      p[i].x = Math.min(W - 12, Math.max(12, p[i].x + p[i].vx));
      p[i].y = Math.min(H - 12, Math.max(12, p[i].y + p[i].vy));
      p[i].vx *= 0.6; p[i].vy *= 0.6;
    });
  }
  return { p, links };
}

const FILL = { high: "var(--bad)", medium: "var(--warn)", low: "var(--muted)" };

export default function RiskGraph({ graph, selected, onSelect }) {
  const { p, links } = useMemo(() => layout(graph.nodes, graph.edges), [graph]);
  if (!graph.nodes.length) return <p className="muted small">沒有 2 人以上的群組。</p>;
  return (
    <svg className="graph" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="帳號資金關係圖">
      {links.map(([a, b], i) => (
        <line key={i} x1={p[a].x} y1={p[a].y} x2={p[b].x} y2={p[b].y} stroke="var(--line)" strokeWidth={graph.edges[i]?.kind === "same_amount" ? 1 : 1.6}
          strokeDasharray={graph.edges[i]?.kind === "same_amount" ? "3 3" : undefined} />
      ))}
      {graph.nodes.map((n, i) =>
        n.type === "funder" ? (
          <rect key={n.id} x={p[i].x - 7} y={p[i].y - 7} width="14" height="14" rx="3" fill="var(--text)" opacity="0.75">
            <title>資金來源 {n.id}</title>
          </rect>
        ) : (
          <circle key={n.id} cx={p[i].x} cy={p[i].y} r={selected === n.id ? 9 : 6.5} fill={FILL[n.level] || FILL.low}
            stroke={selected === n.id ? "var(--text)" : "var(--surface)"} strokeWidth="2" style={{ cursor: "pointer" }} onClick={() => onSelect?.(n.id)}>
            <title>{`風險 ${n.riskScore}`}</title>
          </circle>
        )
      )}
    </svg>
  );
}
