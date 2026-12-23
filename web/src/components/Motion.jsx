// 動態元件：資金流（光點從粉絲流向合約、再流向主辦方）、抽選開獎（座位圖在 SeatMap.jsx）
import { useEffect, useRef, useState } from "react";
import Mascot from "./Mascot";
import { confetti, firstTime, useReducedMotion } from "../lib/motion";

const NS = "http://www.w3.org/2000/svg";
const FANS = [34, 75, 116];

/**
 * 資金流。pulses 是真實事件（鏈上付款、退款、提領）的清單，每筆 { id, kind: "in" | "out" | "back" }；
 * 每出現一筆新的就放一顆光點：in 粉絲→合約、out 合約→主辦方、back 合約→粉絲（退款）。
 */
export function MoneyFlow({ pulses = [], labels = {} }) {
  const reduce = useReducedMotion();
  const layer = useRef(null);
  const seen = useRef(null);
  const dots = useRef([]);
  const raf = useRef(0);

  useEffect(() => {
    // 第一次載入的舊事件不放光點，只放之後新發生的
    if (seen.current == null) { seen.current = new Set(pulses.map((p) => p.id)); return; }
    const fresh = pulses.filter((p) => !seen.current.has(p.id));
    fresh.forEach((p) => seen.current.add(p.id));
    if (reduce || !layer.current || !fresh.length) return;
    const t0 = performance.now();
    fresh.slice(0, 12).forEach((p, i) => {
      const c = document.createElementNS(NS, "circle");
      c.setAttribute("r", "4.5");
      c.setAttribute("class", `flow-dot ${p.kind}`);
      layer.current.appendChild(c);
      dots.current.push({ c, kind: p.kind, y: FANS[i % 3], t0: t0 + i * 180 });
    });
    const frame = (t) => {
      dots.current = dots.current.filter((d) => {
        const p = (t - d.t0) / 1500;
        if (p < 0) return true;
        if (p >= 1) { d.c.remove(); return false; }
        const e = 1 - Math.pow(1 - p, 2);
        let x, y;
        if (d.kind === "in") { x = 52 + 98 * e; y = d.y + (75 - d.y) * e; }
        else if (d.kind === "back") { x = 150 - 98 * e; y = 75 + (d.y - 75) * e; }
        else { x = 210 + 70 * e; y = 75; }
        d.c.setAttribute("cx", x.toFixed(1));
        d.c.setAttribute("cy", y.toFixed(1));
        return true;
      });
      if (dots.current.length) raf.current = requestAnimationFrame(frame);
    };
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(frame);
  }, [pulses, reduce]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <svg className="flow" viewBox="0 0 360 150" role="img" aria-label="資金流向：粉絲付款進合約代管，活動後結算給主辦方">
      {FANS.map((y) => <line key={y} x1="52" y1={y} x2="150" y2="75" />)}
      <line x1="210" y1="75" x2="280" y2="75" />
      {FANS.map((y, i) => (
        <g key={y}><circle className="flow-node" cx="34" cy={y} r="17" /><text x="34" y={y}>粉絲</text></g>
      ))}
      <rect className="flow-node core" x="150" y="52" width="60" height="46" />
      <text x="180" y="70">合約</text>
      <text x="180" y="85" className="flow-sub">{labels.contract || "代管"}</text>
      <rect className="flow-node" x="280" y="52" width="72" height="46" />
      <text x="316" y="70">主辦方</text>
      <text x="316" y="85" className="flow-sub">{labels.org || "結算"}</text>
      <g ref={layer} />
    </svg>
  );
}

/**
 * 抽選／搶購開獎：號碼快速跳動，停下來揭曉中籤或候補，吉祥物跳起來或垂下觸角。
 * 同一場在同一個分頁只自動播一次；減少動態效果時直接顯示結果。
 */
const autoplay = new Map();
export function DrawReveal({ storageKey, won, number, title, detail, verb = "開獎", formatNumber = (n) => `#${String(n).padStart(4, "0")}` }) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(() => {
    if (!autoplay.has(storageKey)) autoplay.set(storageKey, firstTime(storageKey));
    return reduce || !autoplay.get(storageKey) ? "done" : "rolling";
  });
  const [roll, setRoll] = useState("----");
  const play = () => setShown("rolling");
  const ref = useRef(null);
  // 結果卡可能在畫面外（使用者已捲到下面按購買）：開始揭曉時捲過來
  useEffect(() => { if (shown === "rolling") ref.current?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" }); }, [shown, reduce]);

  useEffect(() => {
    if (shown !== "rolling") return;
    if (reduce) return setShown("done");
    const t0 = performance.now();
    const id = setInterval(() => {
      if (performance.now() - t0 > 1300) { clearInterval(id); setShown("done"); if (won) confetti(ref.current); return; }
      setRoll(String(Math.floor(Math.random() * 9000) + 1000));
    }, 55);
    return () => clearInterval(id);
  }, [shown, reduce, won]);

  const done = shown === "done";
  return (
    <section ref={ref} className={`reveal ${done ? (won ? "is-win" : "is-wait") : "is-rolling"}`}>
      <Mascot mood={done ? (won ? "jump" : "sad") : "idle"} className="reveal-mascot" />
      <div className="reveal-body">
        {(!done || number != null) && <span className="reveal-num" aria-hidden={!done || undefined}>{done ? formatNumber(number) : `#${roll}`}</span>}
        <span className="sr-only" aria-live="polite">{done ? `${verb}結果：${title}` : ""}</span>
        {done ? (
          <>
            <strong className="reveal-title">{title}</strong>
            {detail && <span className="reveal-detail">{detail}</span>}
            <button type="button" className="linkish press" onClick={play}>再看一次{verb}</button>
          </>
        ) : <strong className="reveal-title">{verb}中…</strong>}
      </div>
    </section>
  );
}
