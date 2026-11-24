// 吉祥物（黃色果凍幽靈）：照原圖（public/mascot.png）重畫的 SVG，眼睛、觸角、身體分開，方便各自動。
// mood：idle（待機浮動、眨眼）／jump（開心跳起來）／sad（觸角垂下）
// follow：眼睛跟著游標，身體微微轉向（首頁主視覺用）
import { useEffect, useId, useRef } from "react";
import { useReducedMotion } from "../lib/motion";

const BODY =
  "M100 30 C132 30 154 54 154 90 C162 99 172 104 172 112 C172 119 163 120 155 116 C157 132 161 146 166 152 " +
  "Q160 172 140.5 151 Q127 176 113.5 152 Q100 177 86.5 152 Q73 176 59.5 151 Q40 172 34 152 " +
  "C39 146 43 132 45 116 C37 120 28 119 28 112 C28 104 38 99 46 90 C46 54 68 30 100 30 Z";

export default function Mascot({ mood = "idle", follow = false, className = "", label }) {
  const gid = useId().replace(/:/g, "");
  const svg = useRef(null);
  const pupils = useRef(null);
  const reduce = useReducedMotion();

  useEffect(() => {
    if (!follow || reduce) return;
    let raf = 0;
    const move = (e) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = svg.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height * 0.36);
        const d = Math.hypot(dx, dy) || 1;
        const m = 4.5 * Math.min(1, d / 160);
        pupils.current.style.transform = `translate(${(dx / d) * m}px, ${(dy / d) * m}px)`;
        el.style.setProperty("--turn", `${Math.max(-1, Math.min(1, dx / 400)) * 5}deg`);
      });
    };
    const leave = () => {
      if (pupils.current) pupils.current.style.transform = "";
      svg.current?.style.removeProperty("--turn");
    };
    window.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
    };
  }, [follow, reduce]);

  return (
    <svg ref={svg} className={`mascot is-${mood} ${className}`} viewBox="0 0 200 190" role={label ? "img" : undefined}
      aria-label={label} aria-hidden={label ? undefined : true}>
      <defs>
        <linearGradient id={`mg${gid}`} x1="0.2" y1="0.1" x2="0.85" y2="1">
          <stop offset="0" stopColor="var(--m-light)" />
          <stop offset="0.55" stopColor="var(--m-mid)" />
          <stop offset="1" stopColor="var(--m-deep)" />
        </linearGradient>
      </defs>
      <g className="m-float">
        <g className="m-ant m-ant-l"><path d="M74 38 Q71 28 64 23" /><circle cx="63" cy="22" r="7.5" /></g>
        <g className="m-ant m-ant-r"><path d="M126 38 Q129 28 136 23" /><circle cx="137" cy="22" r="7.5" /></g>
        <g className="m-body">
          <path className="m-skin" d={BODY} fill={`url(#mg${gid})`} />
          <path className="m-shine" d="M62 58 Q66 49 75 44" />
          <circle className="m-shine-dot" cx="59" cy="64" r="2.8" />
          <g className="m-eyes">
            <g ref={pupils} className="m-pupils"><circle cx="82" cy="70" r="5.6" /><circle cx="118" cy="70" r="5.6" /></g>
          </g>
          <circle className="m-cheek" cx="71.5" cy="83" r="8.2" />
          <circle className="m-cheek" cx="128.5" cy="83" r="8.2" />
          <path className="m-mouth" d="M95 77 Q100 82.5 105 77" />
        </g>
      </g>
    </svg>
  );
}
