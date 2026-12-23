// F1 首頁：像一般售票網站——主打活動海報輪播、分類捷徑、「販售中」「即將開賣」兩排活動。
// 防黃牛的說明不放這裡，在「平台資訊」頁（About.jsx）。
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useNow } from "../lib/app";
import { fmtCountdown, priceRange } from "../lib/chain";
import { byPhase, eventPhase, useEventList } from "../lib/events";
import { CATEGORIES, categoryLabel } from "../lib/categories";
import { markFlip, useReducedMotion, useReveal } from "../lib/motion";
import { ErrorBox, Loading } from "../components/ui";
import EventCard from "../components/EventCard";
import { posterSrc } from "../data/photos";

const SLIDES = 5;     // 輪播最多幾場
const ROW = 4;        // 每排最多幾場
const AUTO_MS = 3000; // 自動換下一張

export default function Home() {
  const now = useNow();
  const { data, error, loading } = useEventList();

  const sorted = data ? [...data].sort(byPhase(now)) : [];
  const open = sorted.filter((e) => eventPhase(e, now) === "open");
  const soon = sorted.filter((e) => eventPhase(e, now) === "soon");
  // 輪播：開放中與即將開賣的優先，有海報的優先；都沒有就放最新幾場
  const live = [...open, ...soon];
  const pool = live.length ? live : sorted;
  const slides = [...pool.filter((e) => e.meta?.poster_url), ...pool.filter((e) => !e.meta?.poster_url)].slice(0, SLIDES);

  return (
    <div className="page home">
      {slides.length > 0 ? <Spotlight slides={slides} now={now} /> : <div className="spot spot-empty" aria-hidden />}

      <div className="wrap home-body">
        <nav className="cat-links home-cats" aria-label="依分類找活動">
          <Link to="/events" className="cat-chip">全部活動</Link>
          {CATEGORIES.map((c) => <Link key={c.key} to={`/events?cat=${c.key}`} className="cat-chip">{c.label}</Link>)}
        </nav>

        <ErrorBox error={error} />
        {loading && !data && <Loading shape="rows" count={2} />}
        {data?.length === 0 && <div className="notice">目前沒有活動。</div>}

        <EventRow title="販售中" list={open} more="/events?phase=open" now={now} />
        <EventRow title="即將開賣" list={soon} more="/events?phase=soon" now={now} />
        {data && !open.length && !soon.length && <EventRow title="最新活動" list={sorted} more="/events" now={now} />}

        {data?.length > 0 && <p className="events-more"><Link to="/events" className="btn ghost press">看全部 {data.length} 場活動</Link></p>}

        <Link to="/about" className="about-strip press">
          <span>一個真人一份額度，票只能原價轉讓</span>
          <b>平台資訊</b>
        </Link>
      </div>
    </div>
  );
}

function EventRow({ title, list, more, now }) {
  const cards = useReveal([list.length]);
  if (!list.length) return null;
  return (
    <section className="home-row" aria-labelledby={`row-${title}`}>
      <div className="section-head">
        <h2 id={`row-${title}`}>{title}</h2>
        {list.length > ROW && <Link to={more} className="section-more">看全部 {list.length} 場</Link>}
      </div>
      <div className="event-list" ref={cards}>
        {list.slice(0, ROW).map((e, i) => <EventCard key={e.id} e={e} now={now} eager={i < 3} />)}
      </div>
    </section>
  );
}

/** 主打活動輪播：海報滿版、活動名、日期、場地、票價、一顆按鈕；下面一排活動名當切換鈕 */
function Spotlight({ slides, now }) {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const reduce = useReducedMotion();
  const n = slides.length;
  const cur = slides[Math.min(i, n - 1)];
  const go = (k) => setI(((k % n) + n) % n);
  // 手機：手指左右滑換上一張／下一張，滑的時候畫面跟著手指走；上下滑照常捲頁。電腦版不受影響（只聽觸控事件）
  const touch = useRef(null);
  const [dx, setDx] = useState(0);
  const [dir, setDir] = useState(0); // 1：從右邊進來（下一張）；-1：從左邊進來（上一張）
  const swipe = {
    onTouchStart: (ev) => { const t = ev.touches[0]; touch.current = { x: t.clientX, y: t.clientY, axis: null }; setPaused(true); },
    onTouchMove: (ev) => {
      const s0 = touch.current;
      if (!s0 || n < 2) return;
      const t = ev.touches[0], mx = t.clientX - s0.x, my = t.clientY - s0.y;
      if (!s0.axis && Math.hypot(mx, my) > 8) s0.axis = Math.abs(mx) > Math.abs(my) ? "x" : "y";
      if (s0.axis === "x" && !reduce) setDx(mx);
      if (s0.axis === "x") s0.dx = mx;
    },
    onTouchEnd: () => {
      const s0 = touch.current;
      touch.current = null;
      setPaused(false);
      setDx(0);
      if (s0?.axis !== "x" || Math.abs(s0.dx || 0) < 50) return;
      const step = s0.dx < 0 ? 1 : -1;
      setDir(step);
      go(i + step);
    },
  };
  swipe.onTouchCancel = swipe.onTouchEnd;

  useEffect(() => {
    if (reduce || paused || n < 2) return;
    const id = setTimeout(() => setI((k) => (k + 1) % n), AUTO_MS);
    return () => clearTimeout(id);
  }, [i, n, reduce, paused]);

  return (
    <section className="spot" aria-roledescription="輪播" aria-label="主打活動"
      onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)} onBlur={() => setPaused(false)} {...swipe}>
      {slides.map((e, k) => {
        const poster = posterSrc(e.meta?.poster_url);
        return poster
          ? <img key={e.id} className={`spot-bg${k === i ? " on" : ""}`} src={poster} alt="" fetchpriority={k === 0 ? "high" : undefined} loading={k === 0 ? undefined : "lazy"} style={k === i && dx ? { transform: `translateX(${dx}px)`, transition: "none" } : undefined} />
          : <img key={e.id} className={`spot-bg${k === i ? " on" : ""}`} src="/hero-crowd.webp" alt="" style={k === i && dx ? { transform: `translateX(${dx}px)`, transition: "none" } : undefined} />;
      })}
      <div className="spot-inner wrap" style={dx ? { transform: `translateX(${dx}px)` } : undefined}>
        <SpotSlide key={cur.id} e={cur} now={now} dir={dir} />
        {n > 1 && (
          <div className="spot-arrows">
            <button type="button" className="spot-arrow press" onClick={() => go(i - 1)} aria-label="上一個活動"><ChevronLeft size={22} aria-hidden /></button>
            <button type="button" className="spot-arrow press" onClick={() => go(i + 1)} aria-label="下一個活動"><ChevronRight size={22} aria-hidden /></button>
          </div>
        )}
      </div>
      {n > 1 && (
        <div className="spot-tabs wrap" role="tablist" aria-label="選擇主打活動">
          {slides.map((e, k) => (
            <button key={e.id} type="button" role="tab" aria-selected={k === i} className={`spot-tab${k === i ? " on" : ""}${paused || reduce ? "" : " run"}`} onClick={() => go(k)}>
              <span className="spot-tab-date">{md(e.startTime)}</span>
              <span className="spot-tab-title">{e.meta?.title || `活動 #${e.id}`}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function SpotSlide({ e, now, dir = 0 }) {
  const ref = useRef(null);
  const d = new Date(e.startTime * 1000);
  const phase = eventPhase(e, now);
  const status = phase === "open"
    ? (e.mode === "batch" ? "販售中" : "抽選登記中")
    : phase === "soon" ? `${fmtCountdown(e.regStart - now)} 後${e.mode === "batch" ? "開賣" : "開放登記"}` : null;
  const cta = phase === "open" ? (e.mode === "batch" ? "立即搶購" : "前往登記") : "查看活動";
  return (
    <div ref={ref} className={`spot-slide${dir > 0 ? " from-next" : dir < 0 ? " from-prev" : ""}`}>
      <p className="spot-kind">
        {e.meta?.category && <span>{categoryLabel(e.meta.category)}</span>}
        {status && <span className="spot-status">{status}</span>}
      </p>
      <h1 className="spot-title">{e.meta?.title || `活動 #${e.id}`}</h1>
      <p className="spot-meta">
        <span>{d.getFullYear()}/{d.getMonth() + 1}/{d.getDate()}（{d.toLocaleString("zh-TW", { weekday: "short" })}）{d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
        {e.meta?.venue && <span>{e.meta.venue}</span>}
        <span>{priceRange(e)}</span>
      </p>
      <Link to={`/e/${e.id}`} className="btn spot-cta press" onClick={() => markFlip(e.id, ref.current)}>{cta}</Link>
    </div>
  );
}

const md = (unix) => { const d = new Date(unix * 1000); return `${d.getMonth() + 1}/${d.getDate()}`; };
