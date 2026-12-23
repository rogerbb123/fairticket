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
export function CountUp({ value, format = (n) => n.toLocaleString("zh-TW"), className = "", intro = false }) {
  const reduce = useReducedMotion();
  const start = intro && !reduce ? 0 : value; // intro：一出現就從 0 數上去（統計數字）
  const [shown, setShown] = useState(start);
  const [bump, setBump] = useState(0);
  const prev = useRef(start);
  useEffect(() => {
    const from = prev.current;
    if (typeof value !== "number" || typeof from !== "number" || from === value || reduce) {
      prev.current = value;
      return setShown(value);
    }
    const t0 = performance.now(), T = 600;
    let raf;
    const step = (t) => {
      if (prev.current !== value) { prev.current = value; if (!intro) setBump((b) => b + 1); }
      const p = Math.min(1, Math.max(0, (t - t0) / T));
      setShown(Math.round(from + (value - from) * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, reduce, intro]);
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

/**
 * 捲到才浮上來：容器裡的項目第一次進入畫面時依序淡入上移，每個項目只播一次。
 * 不預先把內容藏起來（用 element.animate 播放），動畫沒跑也看得到全部內容。
 * 項目裡標 data-stamp 的元素（例如「擋下」標籤）會接著像蓋章一樣落下。
 * @param deps 清單內容改變時重新找項目；selector 不給就是容器的直接子元素
 */
const revealed = new WeakSet();
export function useReveal(deps = [], selector = ":scope > *") {
  const reduce = useReducedMotion();
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (reduce || !ref.current) return;
    const play = (els) => els.forEach((el, i) => {
      if (revealed.has(el)) return;
      revealed.add(el);
      const delay = Math.min(i, 8) * 70;
      el.animate([{ opacity: 0, translate: "0 26px" }, { opacity: 1, translate: "0 0" }], { duration: 520, delay, easing: EASE_OUT, fill: "backwards" });
      el.querySelectorAll("[data-stamp]").forEach((s) => stamp(s, delay + 280));
    });
    const items = [...ref.current.querySelectorAll(selector)].filter((el) => !revealed.has(el));
    const inView = (el) => { const r = el.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; };
    play(items.filter(inView)); // 一開始就在畫面裡的直接播，不等觀察器，免得先閃一下
    const io = new IntersectionObserver((entries) => {
      const seen = entries.filter((e) => e.isIntersecting).map((e) => e.target);
      seen.forEach((el) => io.unobserve(el));
      play(seen);
    });
    items.filter((el) => !revealed.has(el)).forEach((el) => io.observe(el));
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduce, ...deps]);
  return ref;
}

const EASE_OUT = "cubic-bezier(.2,.8,.2,1)";

/** 蓋章：從大落到原本的大小 */
function stamp(el, delay) {
  el.animate([{ opacity: 0, scale: 1.9, rotate: "-10deg" }, { opacity: 1, scale: 0.94, rotate: "2deg", offset: 0.7 }, { opacity: 1, scale: 1, rotate: "0deg" }], { duration: 340, delay, easing: "ease-in", fill: "backwards" });
}

/** 撒票花：中籤、搶到票時從元素中間噴出小票紙片，播完自動移除 */
const CONFETTI = ["#f2711c", "#ffb36b", "#f3e7d6", "#fdeaa4", "#62d49c", "#b23a0e"];
export function confetti(el) {
  if (!el || window.matchMedia(QUERY).matches) return;
  const r = el.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.className = "confetti";
  layer.setAttribute("aria-hidden", "true");
  document.body.appendChild(layer);
  const runs = Array.from({ length: 44 }, (_, i) => {
    const p = document.createElement("i");
    p.style.cssText = `left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;background:${CONFETTI[i % CONFETTI.length]}`;
    layer.appendChild(p);
    const a = (-90 + (Math.random() - 0.5) * 150) * (Math.PI / 180), d = 140 + Math.random() * 240;
    const x = Math.cos(a) * d * 1.3, y = Math.sin(a) * d, turn = (Math.random() - 0.5) * 900;
    return p.animate([
      { transform: "translate(0, 0) scale(.4)", opacity: 1, easing: "cubic-bezier(.1,.7,.3,1)" },
      { transform: `translate(${x}px, ${y}px) rotate(${turn / 2}deg)`, opacity: 1, offset: 0.35, easing: "cubic-bezier(.5,0,.8,.6)" },
      { transform: `translate(${x * 1.25}px, ${y + 420}px) rotate(${turn}deg)`, opacity: 0 },
    ], { duration: 1700 + Math.random() * 700, fill: "forwards" }).finished;
  });
  Promise.allSettled(runs).then(() => layer.remove());
}

/** 導覽列的指示條：量出目前頁面那個連結的位置寫成 CSS 變數，換頁時從舊的滑到新的 */
export function useNavSlider(dep) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const nav = ref.current;
    if (!nav) return;
    const place = () => {
      const on = nav.querySelector("a.active");
      nav.classList.toggle("has-active", !!on);
      if (!on) return;
      nav.style.setProperty("--nav-x", `${on.offsetLeft}px`);
      nav.style.setProperty("--nav-w", `${on.offsetWidth}px`);
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [dep]);
  return ref;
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
