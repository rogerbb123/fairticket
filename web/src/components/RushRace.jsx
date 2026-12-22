// 搶票起跑線動畫（W4）：播放 rush:testnet／rush-sim 的結果（格式見 docs/計畫-紅隊視覺化與同一起跑線.md 附錄 A.3）。
// 時間軸上每個點是一筆訂單：腳本在 0.05 秒、真人陸續按下；每批時間到就封存，同一批公平洗牌後標出中選者。
import { useEffect, useRef, useState } from "react";
import { useApp } from "../lib/app";

const LANES = [
  ["bot", "搶票腳本"],
  ["sim", "準時的真人"],
  ["late", "晚到的人"],
  ["real", "隊員（網頁）"],
];
const W = 720, LEFT = 96, RIGHT = 16, LANE_H = 44, TOP = 30;
const PLAY_MS = 7000;

export default function RushRace({ data }) {
  const { txLink } = useApp();
  const lanes = LANES.filter(([k]) => data.participants.some((p) => p.kind === k));
  const at = (p) => p.pressAt ?? p.blockAt ?? 0; // 隊員沒有按下時間，用上鏈時間
  const shown = data.participants.filter((p) => p.batch != null || p.status === "failed");
  const lastT = Math.max(...shown.map(at), 0);
  const T = Math.max(2, Math.ceil((lastT + 1) / data.batchSecs)) * data.batchSecs;
  const H = TOP + lanes.length * LANE_H + 26;
  const x = (t) => LEFT + ((t + 1) / (T + 1)) * (W - LEFT - RIGHT);

  const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  const [t, setT] = useState(reduce ? T : -1);
  const raf = useRef(0);
  function play() {
    cancelAnimationFrame(raf.current);
    const start = performance.now();
    const step = (now) => {
      const next = -1 + ((now - start) / PLAY_MS) * (T + 1);
      setT(Math.min(T, next));
      if (next < T) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
  }
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const closed = (batch) => t >= batch * data.batchSecs; // 第 batch 批（從 1 起算）是否已封存洗牌
  const first = data.batches.find((b) => b.batch === 1);
  const bot = data.participants.find((p) => p.kind === "bot");
  const rate = data.simulation.winRate;
  const firstHumans = data.participants.filter((p) => p.batch === 1 && p.kind !== "bot").length;
  const fastest = Math.min(...data.participants.filter((p) => p.batch === 1 && p.kind !== "bot").map(at));

  return (
    <div className="card rush">
      <div className="row between">
        <h3 style={{ margin: 0 }}>搶票起跑線</h3>
        <span className={`badge ${data.source === "testnet" ? "ok" : ""}`}>{data.source === "testnet" ? "ME 測試網實測" : "本機模擬（真實時間）"}</span>
      </div>
      <p className="small muted">
        {data.supply} 張票、每 {data.batchSecs} 秒一批。腳本在開賣後 {(bot?.pressAt ?? 0.05).toFixed(2)} 秒就下單，最快的真人晚了 {Number.isFinite(fastest) ? fastest.toFixed(1) : "—"} 秒，但都落在第 1 批，同一批之內公平隨機。
      </p>

      <div className="rush-scroll">
      <svg viewBox={`0 0 ${W} ${H}`} className="rush-svg" role="img"
        aria-label={`第 1 批 ${first?.orders ?? 0} 筆訂單搶 ${data.supply} 張；模擬 ${data.simulation.runs} 次，腳本中選率 ${(rate.bot * 100).toFixed(1)}%、第 1 批真人 ${(rate.sim * 100).toFixed(1)}%`}>
        {/* 批次底色與分隔線 */}
        {Array.from({ length: T / data.batchSecs }, (_, i) => (
          <g key={i}>
            <rect x={x(i * data.batchSecs)} y={TOP - 8} width={x((i + 1) * data.batchSecs) - x(i * data.batchSecs)} height={lanes.length * LANE_H}
              className={`rush-batch${i % 2 ? " alt" : ""}${closed(i + 1) ? " done" : ""}`} />
            <text x={x(i * data.batchSecs) + 6} y={TOP - 14} className="rush-label">第 {i + 1} 批{closed(i + 1) ? "・已洗牌" : ""}</text>
          </g>
        ))}
        {lanes.map(([k, label], li) => (
          <text key={k} x={8} y={TOP + li * LANE_H + LANE_H / 2} className="rush-lane">{label}</text>
        ))}
        {/* 開賣線與時間游標 */}
        <line x1={x(0)} x2={x(0)} y1={TOP - 8} y2={TOP + lanes.length * LANE_H} className="rush-open" />
        <text x={x(0)} y={H - 8} className="rush-label" textAnchor="middle">開賣</text>
        {Array.from({ length: T / data.batchSecs }, (_, i) => (
          <text key={i} x={x((i + 1) * data.batchSecs)} y={H - 8} className="rush-label" textAnchor="middle">{(i + 1) * data.batchSecs} 秒</text>
        ))}
        {t > -1 && t < T && <line x1={x(t)} x2={x(t)} y1={TOP - 8} y2={TOP + lanes.length * LANE_H} className="rush-cursor" />}

        {shown.map((p, i) => {
          const li = lanes.findIndex(([k]) => k === p.kind);
          const cy = TOP + li * LANE_H + LANE_H / 2 + (p.kind === "bot" ? 0 : ((i % 3) - 1) * 10);
          if (t < at(p)) return null;
          const done = p.batch != null ? closed(p.batch) : t >= T;
          const tone = !done ? "wait" : p.status;
          const tip = `${p.id}：${at(p).toFixed(2)} 秒按下，${p.batch ? `第 ${p.batch} 批，` : ""}${{ filled: "中選", refunded: "沒中，全額退款", failed: "沒送上鏈或被拒" }[p.status]}`;
          const link = data.source === "testnet" && p.txHash ? txLink(p.txHash) : null;
          const dot = p.kind === "bot"
            ? <rect x={x(at(p)) - 7} y={cy - 7} width={14} height={14} className={`rush-dot ${tone}`}><title>{tip}</title></rect>
            : <circle cx={x(at(p))} cy={cy} r={6} className={`rush-dot ${tone}`}><title>{tip}</title></circle>;
          return <g key={p.id}>{link ? <a href={link} target="_blank" rel="noreferrer">{dot}</a> : dot}</g>;
        })}
      </svg>
      </div>

      <div className="row between rush-legend small">
        <span><i className="rush-key filled" />中選 <i className="rush-key refunded" />沒中（全額退款） <i className="rush-key wait" />等待洗牌</span>
        <button type="button" className="btn small ghost" onClick={play}>{t >= T ? "重新播放" : t > -1 ? "播放中…" : "播放"}</button>
      </div>

      <h4 className="rush-sub">把第 1 批重新洗牌 {data.simulation.runs} 次的中選率</h4>
      <div className="rush-bars">
        {[["bot", "搶票腳本"], ["sim", `第 1 批真人（${firstHumans} 人平均）`]].map(([k, label]) => (
          <div key={k} className="rush-bar">
            <span>{label}</span>
            <div className="rush-track"><div className={`rush-fill ${k}`} style={{ width: `${rate[k] * 100}%` }} /></div>
            <b>{(rate[k] * 100).toFixed(1)}%</b>
          </div>
        ))}
      </div>
      <p className="hint">快幾秒沒有用：同一批之內每個人機會一樣。準時按下的人一定贏過晚到的人（晚到的人只能買第 1 批剩下的票）。{data.source !== "testnet" && "這張圖是本機鏈照真實時間重播的搶票資料；ME 測試網上的同類交易見上方卡片的「鏈上證據」。"}</p>
    </div>
  );
}
