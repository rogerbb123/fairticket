// 群組關係圖（資金追蹤風格）：每個群組一個框，框內由左到右是完整的金流路徑：
//   上游金主 → 資金來源（含交易所）→ 登記者 → 買家（票轉給誰）→ 回收錢包。
// 登記者依資金來源分組排列、其他欄對齊自己連到的節點，線才不會交叉成一團。
// 只給一位登記者的「個人錢包」預設不畫（人人都有，畫出來只會蓋住共同金主），可在圖例打開。
// 圖下方的「路徑說明」把同一個群組照時間順序寫成文字（金額、筆數、時間、票的去向）。
// 連線有箭頭與「筆數 · 金額」標籤，光點沿箭頭流動＝錢的方向；節點會輕微浮動、可拖曳（放開後彈回）。
// 位置在 requestAnimationFrame 裡直接改 DOM（不經過 React 重繪）。
import { useEffect, useMemo, useRef, useState } from "react";

const W = 760;
const GAP = 14;
const HEAD = 28;
const FOOT = 26;
const ROW = 32;
const MAX_ROWS = 12;
const SUB = 44;
const LV = { high: 2, medium: 1, low: 0 };
const LV_NAME = ["低風險群組", "中風險群組", "疑似集團"];
const LV_CLASS = ["low", "medium", "high"];
const LV_BADGE = ["", "warn", "bad"];
const FLOW = new Set(["funding", "exchange", "sweep", "transfer"]);
const IN = new Set(["funding", "exchange"]);
const ROLE = ["上游金主", "資金來源", "登記者", "買家", "回收錢包"];
const COL = { upstream: 0, source: 1, personal: 1, exchange: 1, registrant: 2, buyer: 3, collector: 4 };
const ROLE_NAME = { upstream: "上游金主", source: "共同資金來源", personal: "個人錢包（只給一位登記者）", exchange: "交易所或大型熱錢包", buyer: "買家（收到轉讓的票）", collector: "回收錢包" };
const LABEL_EDGES = 8;
const SOLO = -1; // 彼此沒有資金關係、各自把票轉給別人的帳號（AI 服務以 clusterId = -1 送來）
// AI 的理由代碼（「特徵=數值」）→ 給主辦方看的說法
const REASON = {
  funder_fanin: "多人由同一個金主注資", reg_delay_sec: "開放後很快登記", wallet_age_hr: "錢包很新", funded_exact_price: "剛好注資票價",
  gave_away_all: "票全部轉出", transfer_discount: "低價或 0 元轉讓", sweep_fanin: "事後把錢轉到同一個錢包", cluster_size: "群組人數多",
  layered_funding: "經中間錢包多層注資", cluster_reg_spread_sec: "群組登記時間集中",
};

const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const fmt = (x) => (x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toFixed(3) : x > 0 ? x.toPrecision(2) : "0");
const dur = (s) => (s < 60 ? `${Math.round(s)} 秒` : s < 3600 ? `${Math.round(s / 60)} 分鐘` : s < 86400 ? `${+(s / 3600).toFixed(1)} 小時` : `${+(s / 86400).toFixed(1)} 天`);
const p2 = (n) => String(n).padStart(2, "0");
function when(a, b) {
  if (a == null) return "";
  const A = new Date(a * 1000), B = new Date((b ?? a) * 1000);
  const day = (d) => `${d.getMonth() + 1}/${d.getDate()}`, hm = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  if (b == null || b - a < 60) return `${day(A)} ${hm(A)}`;
  return day(A) === day(B) ? `${day(A)} ${hm(A)}–${hm(B)}` : `${day(A)} ${hm(A)} – ${day(B)} ${hm(B)}`;
}
const span = (list) => {
  const t = list.flatMap((e) => [e.firstAt, e.lastAt]).filter((x) => x != null);
  return t.length ? when(Math.min(...t), Math.max(...t)) : "";
};
const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

// 登記者以外的錢包在金流裡的位置
function roleOf(n, i, edges, nodes) {
  if (n.type === "registrant") return "registrant";
  const mine = edges.filter((e) => e.from === i || e.to === i);
  if (mine.some((e) => e.kind === "sweep" && e.to === i)) return "collector";
  if (mine.some((e) => e.kind === "transfer" && e.to === i)) return "buyer";
  const funded = mine.filter((e) => e.kind === "funding" && e.from === i);
  if (funded.some((e) => nodes[e.to].type !== "registrant")) return "upstream";
  return mine.length === 1 && funded.length === 1 ? "personal" : "source";
}

// 把想要的 y 座標排進 [top, bottom]，彼此至少隔一列
function spread(want, top, bottom) {
  const order = want.map((y, k) => [y, k]).sort((a, b) => a[0] - b[0]);
  const y = [];
  order.forEach(([w], j) => (y[j] = Math.max(j ? y[j - 1] + ROW : top, w)));
  for (let j = y.length - 1; j >= 0; j--) y[j] = Math.min(y[j], bottom - (y.length - 1 - j) * ROW);
  const out = [];
  order.forEach(([, k], j) => (out[k] = y[j]));
  return out;
}

function build(graph, accounts, showPersonal) {
  const acc = new Map((accounts || []).map((a) => [a.wallet.toLowerCase(), a]));
  const all = graph.nodes;
  const idxAll = new Map(all.map((n, i) => [n.id, i]));
  const raw = graph.edges
    .map((e) => ({ from: idxAll.get(e.source), to: idxAll.get(e.target), kind: e.kind || "funding", count: e.count || 1, amount: e.amount || 0, firstAt: e.firstAt ?? null, lastAt: e.lastAt ?? null }))
    .filter((e) => e.from != null && e.to != null);
  const roleAll = all.map((n, i) => roleOf(n, i, raw, all));
  // 個人錢包：不畫時改記在登記者身上（提示框與路徑說明會提到）
  const own = new Map();
  for (const e of raw) {
    if (roleAll[e.from] !== "personal") continue;
    const o = own.get(all[e.to].id) || { count: 0, amount: 0 };
    o.count += e.count; o.amount += e.amount;
    own.set(all[e.to].id, o);
  }
  const hide = roleAll.map((r) => !showPersonal && r === "personal");
  const nodes = [], role = [], remap = new Map();
  all.forEach((n, i) => { if (!hide[i]) { remap.set(i, nodes.length); nodes.push(n); role.push(roleAll[i]); } });
  const edges = raw.filter((e) => !hide[e.from] && !hide[e.to]).map((e) => ({ ...e, from: remap.get(e.from), to: remap.get(e.to) }));
  // 交易所入金不算關係，但要看得到錢最早從哪來：每個群組畫一個「交易所」節點
  const exOf = new Map();
  nodes.slice().forEach((n, i) => {
    if (!n.exchange) return;
    if (!exOf.has(n.clusterId)) {
      exOf.set(n.clusterId, nodes.length);
      nodes.push({ id: `exchange:${n.clusterId}`, type: "exchange", clusterId: n.clusterId });
      role.push("exchange");
    }
    edges.push({ from: exOf.get(n.clusterId), to: i, kind: "exchange", ...n.exchange });
  });
  const col = role.map((r) => COL[r]);

  // 進出筆數與金額
  const io = nodes.map(() => ({ inN: 0, outN: 0, inAmt: 0, outAmt: 0 }));
  for (const e of edges) {
    if (!FLOW.has(e.kind)) continue;
    io[e.from].outN += e.count; io[e.from].outAmt += e.amount;
    io[e.to].inN += e.count; io[e.to].inAmt += e.amount;
  }
  const kids = nodes.map((_, i) => edges.filter((e) => e.from === i && IN.has(e.kind) && col[e.to] === 2).length);
  const score = (i) => nodes[i].riskScore || 0;

  const byC = new Map();
  nodes.forEach((n, i) => {
    if (!byC.has(n.clusterId)) byC.set(n.clusterId, []);
    byC.get(n.clusterId).push(i);
  });
  const clusters = [...byC.entries()]
    .map(([id, members]) => {
      const regs = members.filter((i) => col[i] === 2);
      // 群組等級看多數成員（同票數取較高）：12 人福委會裡混進 1 個人頭時，框仍是「中風險群組」，不會整組被標成集團
      const n = [0, 0, 0];
      regs.forEach((i) => n[LV[nodes[i].level] || 0]++);
      const lv = [2, 1, 0].reduce((best, k) => (n[k] > n[best] ? k : best), 2);
      const c = { id, members, regs: regs.length, max: Math.max(0, ...regs.map(score)), lv: regs.length ? lv : 0, mix: n };
      // 資金來源：共同來源在前（注資人數多的優先），個人錢包與交易所在後；登記者照自己的來源分組
      const rank = { upstream: 0, source: 0, personal: 1, exchange: 2 };
      const srcs = members.filter((i) => col[i] < 2).sort((a, b) => rank[role[a]] - rank[role[b]] || kids[b] - kids[a] || (nodes[a].id < nodes[b].id ? -1 : 1));
      const order = new Map(srcs.map((i, k) => [i, k]));
      const parent = (i) => Math.min(Infinity, ...edges.filter((e) => e.to === i && IN.has(e.kind) && order.has(e.from)).map((e) => order.get(e.from)));
      const pOf = new Map(regs.map((i) => [i, parent(i)]));
      regs.sort((a, b) => pOf.get(a) - pOf.get(b) || score(b) - score(a) || (nodes[a].id < nodes[b].id ? -1 : 1));
      const cols = new Map();
      for (const i of members) {
        if (!cols.has(col[i])) cols.set(col[i], []);
        if (col[i] !== 2) cols.get(col[i]).push(i);
      }
      cols.set(2, regs);
      c.cols = [...cols.entries()].sort((a, b) => a[0] - b[0]).map(([k, list]) => ({ k, list, subs: k === 2 ? Math.ceil(list.length / MAX_ROWS) : 1 }));
      c.rows = Math.max(...c.cols.map((x) => (x.k === 2 ? Math.min(x.list.length, MAX_ROWS) : x.list.length)));
      c.minW = Math.max(170, c.cols.reduce((s, x) => s + 118 + (x.subs - 1) * SUB, 0) + 40);
      c.h = HEAD + c.rows * ROW + FOOT;
      return c;
    })
    .sort((a, b) => (a.id === SOLO) - (b.id === SOLO) || b.lv - a.lv || b.max - a.max || b.members.length - a.members.length);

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

  // 目標位置：登記者先排（超過 MAX_ROWS 分子欄），其他欄對齊自己連到的節點的平均高度
  const of = new Array(nodes.length);
  const target = new Array(nodes.length);
  for (const c of clusters) {
    const K = c.cols.length;
    const top = c.y + HEAD + ROW / 2, bottom = c.y + c.h - FOOT - ROW / 2 + 6, mid = (top + bottom) / 2;
    const cx = new Map(c.cols.map((cc, ci) => [cc.k, c.x + (c.w * (ci + 0.5)) / K]));
    c.members.forEach((i) => (of[i] = c));
    const R = c.cols.find((cc) => cc.k === 2);
    R.list.forEach((i, j) => {
      const sub = Math.floor(j / MAX_ROWS), r = j % MAX_ROWS;
      const inSub = Math.min(R.list.length - sub * MAX_ROWS, MAX_ROWS);
      target[i] = { x: cx.get(2) + (sub - (R.subs - 1) / 2) * SUB, y: mid - ((inSub - 1) * ROW) / 2 + r * ROW };
    });
    const mean = (list) => (list.length ? sum(list, (i) => target[i].y) / list.length : mid);
    const place = (k, linked) => {
      const cc = c.cols.find((x) => x.k === k);
      if (!cc) return;
      const ys = spread(cc.list.map((i) => mean(linked(i).filter((j) => target[j]))), top, bottom);
      cc.list.forEach((i, j) => (target[i] = { x: cx.get(k), y: ys[j] }));
      cc.list.sort((a, b) => target[a].y - target[b].y);
    };
    place(1, (i) => edges.filter((e) => e.from === i && IN.has(e.kind)).map((e) => e.to));
    place(0, (i) => edges.filter((e) => e.from === i && e.kind === "funding").map((e) => e.to));
    place(3, (i) => edges.filter((e) => e.to === i && e.kind === "transfer").map((e) => e.from));
    place(4, (i) => edges.filter((e) => e.to === i && e.kind === "sweep").map((e) => e.from));
  }
  let seed = 11;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const p = target.map((t) => ({ x: t.x, y: t.y, vx: 0, vy: 0, ph: rand() * 20 }));
  edges.forEach((e) => (e.ph = Math.abs(rand())));
  // 同一欄上下相鄰太近時不畫地址與進出筆數（會互相重疊），改由滑過的提示框顯示
  const crowded = new Array(nodes.length).fill(false);
  clusters.forEach((c) => c.cols.forEach((cc) => cc.list.forEach((i, j) => {
    const near = (k) => cc.list[k] != null && Math.abs(target[cc.list[k]].y - target[i].y) < 46;
    crowded[i] = near(j - 1) || near(j + 1);
  })));
  const personal = roleAll.filter((r) => r === "personal").length;
  return { nodes, role, clusters, of, col, io, crowded, target, p, edges, acc, own, personal, H: Math.max(y - GAP, 60), drag: -1 };
}

// 登記者的票：null 沒拿到、held 還在手上、gone 已釋出或全部轉出
function ticketOf(S, n) {
  const f = S.acc.get(n.id.toLowerCase())?.features;
  if (!f?.acquired) return null;
  return f.gave_away_all || f.release_after_claim_hr != null ? "gone" : "held";
}

// 路徑說明：把一個群組的金流照時間順序寫成文字
function story(S, c) {
  const inC = (e) => S.of[e.from] === c;
  const E = S.edges.filter(inC);
  const regs = c.members.filter((i) => S.col[i] === 2);
  const feats = regs.map((i) => S.acc.get(S.nodes[i].id.toLowerCase())?.features).filter(Boolean);
  const steps = [];
  const up = E.filter((e) => e.kind === "funding" && S.col[e.to] < 2);
  if (up.length) {
    steps.push({ stage: "上游", when: span(up), text: `${new Set(up.map((e) => e.from)).size} 個上游錢包把 ${fmt(sum(up, (e) => e.amount))} MEC 分給 ${new Set(up.map((e) => e.to)).size} 個中間錢包（${sum(up, (e) => e.count)} 筆）。刻意多分一層，登記者看起來就沒有共同金主。` });
  }
  const notes = [];
  const shared = E.filter((e) => e.kind === "funding" && S.col[e.to] === 2 && S.role[e.from] !== "personal");
  if (shared.length) {
    const n = sum(shared, (e) => e.count), amt = sum(shared, (e) => e.amount);
    notes.push({ when: span(shared), text: `${new Set(shared.map((e) => e.from)).size} 個共同資金來源注資給 ${new Set(shared.map((e) => e.to)).size} 位登記者：${n} 筆、共 ${fmt(amt)} MEC，平均每筆 ${fmt(amt / n)} MEC。` });
  }
  const ex = E.filter((e) => e.kind === "exchange");
  if (ex.length) {
    // 只算交易所入金的這幾人裡，有虛線（同時段相同金額）相連的
    const exTo = new Set(ex.map((e) => e.to));
    const linked = new Set(E.filter((e) => e.kind === "same_amount").flatMap((e) => [e.from, e.to]).filter((i) => exTo.has(i)));
    notes.push({ when: span(ex), text: `${ex.length} 人直接從交易所入金（共 ${fmt(sum(ex, (e) => e.amount))} MEC）。交易所人人都用，本身不算關係${linked.size ? `；但其中 ${linked.size} 人在同一小時內收到幾乎相同的金額（圖上的虛線）` : ""}。` });
  }
  const exact = feats.filter((f) => f.funded_exact_price).length;
  if (exact) notes.push({ text: `${exact} 人在登記前收到的金額剛好夠買一張票。` });
  const mine = regs.filter((i) => S.own.has(S.nodes[i].id)).length;
  if (mine) notes.push({ text: `另有 ${mine} 人也從只給自己一個人的錢包入金（個人錢包，圖上預設不畫）。` });
  if (notes.length) steps.push({ stage: "入金", notes });
  const delays = feats.map((f) => f.reg_delay_sec).filter((x) => x != null);
  if (delays.length) {
    const quick = delays.filter((d) => d <= 60).length, lo = dur(Math.min(...delays)), hi = dur(Math.max(...delays));
    steps.push({ stage: "登記", text: `${regs.length} 人登記：${lo === hi ? `都在開放後約 ${lo}` : `最早在開放後 ${lo}，最晚 ${hi}`}${quick > 1 ? `；${quick} 人在開放後 1 分鐘內` : ""}。` });
  }
  if (feats.length) {
    const got = feats.filter((f) => f.acquired);
    const rel = got.filter((f) => f.release_after_claim_hr != null);
    const gave = got.filter((f) => f.gave_away_all && f.release_after_claim_hr == null);
    const free = gave.filter((f) => (f.transfer_discount ?? 0) >= 0.99).length;
    const parts = [];
    if (rel.length) parts.push(`${rel.length} 人領票後把票釋出回候補池（最快 ${dur(Math.min(...rel.map((f) => f.release_after_claim_hr)) * 3600)}後）`);
    if (gave.length) parts.push(`${gave.length} 人把票全部轉給別人${free ? `（${free} 人以 0 元轉出）` : ""}`);
    steps.push({ stage: "票的去向", when: span(E.filter((e) => e.kind === "transfer")), text: got.length ? `${got.length} 人拿到票；${parts.length ? parts.join("；") : "還沒有人釋出或轉讓"}。` : "目前沒有人拿到票。" });
  }
  const sw = E.filter((e) => e.kind === "sweep");
  if (sw.length) {
    steps.push({ stage: "回收", when: span(sw), text: `${new Set(sw.map((e) => e.from)).size} 人事後把錢轉到同一個錢包（${sum(sw, (e) => e.count)} 筆、共 ${fmt(sum(sw, (e) => e.amount))} MEC）。` });
  }
  // AI 標記這個群組最常見的理由
  const tally = new Map();
  regs.forEach((i) => (S.acc.get(S.nodes[i].id.toLowerCase())?.topReasons || []).forEach((r) => {
    const k = REASON[r.split("=")[0]] || r;
    tally.set(k, (tally.get(k) || 0) + 1);
  }));
  const reasons = c.id === SOLO ? [] : [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, n]) => `${r}（${n} 人）`);
  return { steps, reasons };
}

function step(S, t, float) {
  const { p, target } = S;
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (i === S.drag) { n.vx = n.vy = 0; continue; }
    n.vx += (target[i].x - n.x) * 0.06;
    n.vy += (target[i].y - n.y) * 0.06;
    if (float) {
      n.vx += Math.sin(t / 900 + n.ph) * 0.06;
      n.vy += Math.cos(t / 1150 + n.ph * 1.3) * 0.06;
    }
    n.vx *= 0.78; n.vy *= 0.78;
    n.x += n.vx; n.y += n.vy;
  }
}

const mixText = (c) => {
  const parts = [[2, "高"], [1, "中"], [0, "低"]].filter(([k]) => c.mix?.[k]).map(([k, t]) => `${c.mix[k]} ${t}`);
  return parts.length > 1 ? `（${parts.join("、")}）` : "";
};
const title = (c) => (c.id === SOLO ? `各自把票轉給別人（彼此沒有資金關係）· ${c.regs} 人` : `${LV_NAME[c.lv]} · ${c.regs} 人${mixText(c)}${c.max ? ` · 最高 ${c.max} 分` : ""}`);
const NODE_R = (S, i) => (S.nodes[i].type === "registrant" ? 10 : 11);

function geom(S, e) {
  const a = S.p[e.from], b = S.p[e.to];
  const dx = b.x - a.x, dy = b.y - a.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  const ra = NODE_R(S, e.from) + 1, rb = NODE_R(S, e.to) + 4;
  return { x1: a.x + (dx / d) * ra, y1: a.y + (dy / d) * ra, x2: b.x - (dx / d) * rb, y2: b.y - (dy / d) * rb, dx, dy };
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export default function RiskGraph({ graph, accounts, selected, onSelect }) {
  const [showPersonal, setShowPersonal] = useState(false);
  const S = useMemo(() => build(graph, accounts, showPersonal), [graph, accounts, showPersonal]);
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
  const told = focused || S.clusters[0];
  const tale = story(S, told);
  const edgeCount = new Map();
  S.edges.forEach((e) => edgeCount.set(S.of[e.from], (edgeCount.get(S.of[e.from]) || 0) + 1));
  // 同一個來源超過 8 條線時不畫個別金額（會疊成一團），來源節點上方已有「出 N · 入 N」
  const showLabel = (e) => e.kind !== "same_amount" && (edgeCount.get(S.of[e.from]) || 0) <= LABEL_EDGES;
  const edgeTitle = (e) => (e.kind === "same_amount" ? "同一時段收到幾乎相同的金額" : `${e.kind === "exchange" ? "交易所入金 · " : ""}${e.count} 筆 · ${fmt(e.amount)} MEC${e.firstAt != null ? ` · ${when(e.firstAt, e.lastAt)}` : ""}`);
  const t = tip && S.nodes[tip.i];
  const tix = t && t.type === "registrant" ? ticketOf(S, t) : null;
  const mine = t && S.own.get(t.id);

  return (
    <div className="rg" ref={wrapRef}>
      <div className="rg-scroll">
        <svg ref={svgRef} className="graph rg-svg" viewBox={`0 0 ${W} ${S.H}`} role="img" aria-label="帳號資金關係圖"
          onPointerMove={onMove} onPointerUp={endDrag} onPointerLeave={endDrag}>
          <defs>
            {["funding", "exchange", "sweep", "transfer"].map((k) => (
              <marker key={k} id={`rg-arrow-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`rg-arrow ${k}`} />
              </marker>
            ))}
          </defs>
          {S.clusters.map((c) => (
            <g key={c.id} className={`rg-box ${c.id === SOLO ? "low" : LV_CLASS[c.lv]}${dim(c)}${told === c ? " on" : ""}`}
              onClick={() => setFocus(focus === c.id ? null : c.id)}>
              <rect x={c.x + 0.5} y={c.y + 0.5} width={c.w - 1} height={c.h - 1} rx="12" />
              <text x={c.x + 12} y={c.y + 18} className="rg-box-title">
                {title(c)}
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
                <title>{edgeTitle(e)}</title>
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
            const io = S.io[i], r = S.role[i], tk = n.type === "registrant" ? ticketOf(S, n) : null;
            return (
              <g key={n.id} ref={(el) => (nodeEls.current[i] = el)} transform={`translate(${S.p[i].x},${S.p[i].y})`}
                className={`rg-node${dim(S.of[i])}${selected === n.id ? " sel" : ""}`}
                onPointerDown={(e) => { e.stopPropagation(); S.drag = i; }}
                onPointerEnter={(e) => showTip(e, i)} onPointerLeave={() => setTip(null)}
                onClick={(e) => { e.stopPropagation(); setFocus(S.of[i].id); if (n.type === "registrant") onSelect?.(n.id); }}>
                {n.type === "registrant" ? (
                  <>
                    {n.level === "high" && <circle r="14" className="rg-pulse" />}
                    <circle r={selected === n.id ? 12 : 10} className={`rg-reg ${n.level}`} />
                    <text y="3.5" className="rg-score" textAnchor="middle">{n.riskScore}</text>
                    {tk && <rect x="7" y="-17" width="12" height="8.5" rx="1.5" className={`rg-tix ${tk}`} />}
                  </>
                ) : (
                  <>
                    {!S.crowded[i] && <text y="-16" className="rg-io" textAnchor="middle">{r === "exchange" ? "交易所" : `出 ${io.outN} · 入 ${io.inN}`}</text>}
                    <circle r="11" className={`rg-funder ${r}`} />
                    {r === "buyer"
                      ? <path d="M0,-6 a2.6,2.6 0 1 0 0.01,0 M-5,6 a5,5 0 0 1 10,0" className="rg-wallet" />
                      : r === "exchange"
                        ? <path d="M-6,5 h12 M-5,5 v-6 M0,5 v-6 M5,5 v-6 M-6.5,-1 L0,-6 L6.5,-1 z" className="rg-wallet" />
                        : <path d="M-5,-2 h10 v6 h-10 z M-5,-2 l2,-3 h6 l2,3" className="rg-wallet" />}
                    {!S.crowded[i] && r !== "exchange" && <text y="22" className="rg-addr" textAnchor="middle">{short(n.id)}</text>}
                  </>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {t && (
        <div className="rg-tip" style={{ left: Math.min(tip.x + 14, (wrapRef.current?.clientWidth || 400) - 250), top: tip.y + 14 }}>
          <b>{t.type === "registrant" ? `登記者 · 風險 ${t.riskScore}` : ROLE_NAME[S.role[tip.i]]}</b>
          {t.type === "exchange" ? <span>不當作關係，只標示錢最早從哪來</span> : <code>{t.id}</code>}
          <span>出 {S.io[tip.i].outN} 筆（{fmt(S.io[tip.i].outAmt)} MEC） · 入 {S.io[tip.i].inN} 筆（{fmt(S.io[tip.i].inAmt)} MEC）</span>
          {t.type === "registrant" && <span>票：{tix === "held" ? "拿到，還在手上" : tix === "gone" ? "拿到後已釋出或轉出" : "沒有拿到"}</span>}
          {mine && !showPersonal && <span>另從個人錢包入金 {mine.count} 筆（{fmt(mine.amount)} MEC）</span>}
        </div>
      )}
      <div className="rg-story">
        <div className="rg-story-head">
          <b>路徑說明</b>
          <span className={`badge ${told.id === SOLO ? "" : LV_BADGE[told.lv]}`}>{title(told)}</span>
          {!focused && S.clusters.length > 1 && <span className="muted small">目前是排在最前面的群組，點其他框切換</span>}
        </div>
        <ol>
          {tale.steps.map((s) => (
            <li key={s.stage}>
              <b>{s.stage}</b>
              <div>
                {s.text && <p>{s.text}{s.when && <time> {s.when}</time>}</p>}
                {s.notes?.map((x) => <p key={x.text}>{x.text}{x.when && <time> {x.when}</time>}</p>)}
              </div>
            </li>
          ))}
        </ol>
        {tale.reasons.length > 0 && <p className="rg-why">AI 標記的主要理由：{tale.reasons.join("、")}</p>}
      </div>
      <div className="rg-legend small">
        <span><i className="dot high" />高風險</span>
        <span><i className="dot medium" />中風險</span>
        <span><i className="dot low" />低風險</span>
        <span><i className="tix held" />票在手上</span>
        <span><i className="tix gone" />票已釋出或轉出</span>
        <span><i className="sq" />錢包</span>
        <span><i className="ln funding" />注資</span>
        <span><i className="ln exchange" />交易所入金</span>
        <span><i className="ln sweep" />資金回收</span>
        <span><i className="ln transfer" />票券轉讓</span>
        <span><i className="ln dash" />同額同時注資</span>
        {S.personal > 0 && (
          <label className="rg-toggle"><input type="checkbox" checked={showPersonal} onChange={(e) => setShowPersonal(e.target.checked)} />畫出個人錢包（{S.personal}）</label>
        )}
        {focused ? (
          <button type="button" className="linkish" onClick={() => setFocus(null)}>顯示全部群組</button>
        ) : (
          <span className="muted">點框聚焦群組、滑過看地址、可拖曳</span>
        )}
      </div>
    </div>
  );
}
