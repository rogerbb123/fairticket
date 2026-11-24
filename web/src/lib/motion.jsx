// 動態共用工具：減少動態效果的判斷、數字跳動、跟著滑鼠傾斜、只播一次
// 強度「適中」、節奏「Q彈」：曲線與時間寫在 styles.css 的 --ease-bounce／--dur
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

/** 系統開了「減少動態效果」時回傳 true（設定改變會即時更新） */
export function useReducedMotion() {
  const [reduce, setReduce] = useState(() => typeof window !== "undefined" && window.matchMedia(QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(QUERY);
    const on = () => setReduce(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduce;
}

/**
 * 數字跳動：值變大時從舊值數上去，並加一下「彈跳」class。
 * 數字來自真實資料（鏈上事件、合約查詢），這裡只負責顯示的過程。
 */
export function CountUp({ value, format = (n) => n.toLocaleString("zh-TW"), className = "" }) {
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(value);
  const [bump, setBump] = useState(0);
  const prev = useRef(value);
  useEffect(() => {
    const from = prev.current;
    prev.current = value;
    if (typeof value !== "number" || typeof from !== "number" || from === value) return setShown(value);
    setBump((b) => b + 1);
    if (reduce) return setShown(value);
    const t0 = performance.now(), T = 600;
    let raf;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / T);
      setShown(Math.round(from + (value - from) * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, reduce]);
  return (
    <span key={bump} className={`count${bump && !reduce ? " bump" : ""} ${className}`}>
      {typeof shown === "number" ? format(shown) : shown}
    </span>
  );
}

/**
 * 跟著滑鼠傾斜：回傳要放在元素上的事件。傾斜角度與反光位置寫成 CSS 變數（--rx、--ry、--gx、--gy），
 * 實際的 transform 在 CSS（.tilt）。減少動態效果時不動。
 */
export function useTilt(max = 12) {
  const reduce = useReducedMotion();
  const ref = useRef(null);
  if (reduce) return { ref };
  const set = (x, y) => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty("--ry", `${(x - 0.5) * 2 * max}deg`);
    el.style.setProperty("--rx", `${(0.5 - y) * 2 * max}deg`);
    el.style.setProperty("--gx", `${x * 100}%`);
    el.style.setProperty("--gy", `${y * 100}%`);
    el.dataset.tilting = "";
  };
  return {
    ref,
    onPointerMove: (e) => {
      if (e.pointerType === "touch") return;
      const r = ref.current.getBoundingClientRect();
      set(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)));
    },
    onPointerLeave: () => {
      const el = ref.current;
      if (!el) return;
      ["--rx", "--ry", "--gx", "--gy"].forEach((k) => el.style.removeProperty(k));
      delete el.dataset.tilting;
    },
  };
}

/**
 * 卡片展開（FLIP）：點活動卡片時記下卡片的位置，活動頁的主視覺出現時從那個位置放大到原本的大小；
 * 關掉時反過來，記下主視覺的位置，回到首頁後對應的卡片從那裡縮回去。
 */
let pendingFlip = null;
export function markFlip(id, el) {
  if (el) pendingFlip = { id: String(id), rect: el.getBoundingClientRect() };
}
export function useFlipIn(id, ref, ready = true) {
  const reduce = useReducedMotion();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!ready || !el || !pendingFlip || pendingFlip.id !== String(id)) return;
    const from = pendingFlip.rect;
    pendingFlip = null;
    if (reduce) return;
    if (el.getBoundingClientRect().top > innerHeight || el.getBoundingClientRect().bottom < 0) el.scrollIntoView({ block: "center" });
    const to = el.getBoundingClientRect();
    if (!to.width || !to.height) return;
    el.animate(
      [
        { transformOrigin: "0 0", transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
        { transformOrigin: "0 0", transform: "none" },
      ],
      { duration: 560, easing: "cubic-bezier(.34,1.4,.64,1)" }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, id]);
}

/** 同一個分頁裡只播一次（例如同一場的開獎動畫）：第一次回傳 true */
export function firstTime(key) {
  try {
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, "1");
    return true;
  } catch {
    return false;
  }
}
