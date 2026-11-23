// F1 首頁：照片疊橘色漸層的主視覺（右邊浮著主打活動的票）＋功能標籤列＋「怎麼做到公平」長票＋一人一票示意動畫＋活動票根列表
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Fingerprint, QrCode, Scale, Repeat } from "lucide-react";
import { useApp, useLoad, useNow } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { fmtCountdown, loadAllEvents, priceRange, zoneInfo, zoneStock } from "../lib/chain";
import { ErrorBox, Loading, ModeBadge, StatusBadge } from "../components/ui";
import Mascot from "../components/Mascot";
import Ticket from "../components/Ticket";
import { markFlip, useFlipIn } from "../lib/motion";
import { HERO_PHOTO, posterCredit, posterSrc } from "../data/photos";

// 動畫元件較大，延後載入，不拖慢活動列表
const OneIdDemo = lazy(() => import("../stageshow/OneIdDemo"));

const TAGS = ["實名登記", "鏈上亂數抽選", "分批搶購", "電腦配位", "原價轉讓", "原價候補", "會更新的入場碼", "離線驗票", "手續費代付"];

/** 現在可以登記或購買的活動 */
const isOpen = (e, now) =>
  e.mode === "batch" ? now >= e.regStart && now < e.regEnd && e.sold < e.supply : e.status === "Registering" && e.regEnd > now;

export default function Home() {
  const { contract } = useApp();
  const now = useNow();
  const loc = useLocation();
  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const meta = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    return events.map((e) => ({ ...e, meta: meta[e.id] })).reverse();
  });

  // 主打：第一場開放中的活動（沒有就用最新一場），排在最前面放大
  const featured = data?.find((e) => isOpen(e, now)) || data?.[0];
  const ordered = featured ? [featured, ...data.filter((e) => e !== featured)] : [];

  // 從活動頁「回活動列表」回來時捲到列表
  useEffect(() => {
    if (loc.hash === "#events" && data) document.getElementById("events")?.scrollIntoView({ block: "start" });
  }, [loc.hash, data]);

  // 捲到活動列表時，底色從暗場轉成橘色舞台燈（只動漸層層的透明度）
  const band = useRef(null);
  const [lit, setLit] = useState(false);
  useEffect(() => {
    const el = band.current;
    if (!el || !("IntersectionObserver" in window)) return setLit(true);
    const io = new IntersectionObserver(([en]) => setLit(en.isIntersecting), { rootMargin: "0px 0px -35% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <div className="page home">
      <section className="hero">
        <img className="hero-photo" src="/hero-crowd.webp" alt="" width="1280" height="854" fetchpriority="high" />
        <div className="hero-grid wrap">
          <div className="hero-copy">
            <h1 className="hero-title">買票公平，<br />黃牛搶不到。</h1>
            <p className="hero-lead">主辦方可以選擇抽選或分批搶購。不管哪一種，一個真人就只有一份額度，票只能原價轉讓，賣完還能排原價候補。</p>
            <div className="hero-cta">
              <a className="btn press" href="#events">看現在的活動</a>
              <Link className="btn ghost on-photo press" to="/check">查一張票</Link>
            </div>
          </div>
          <div className="hero-feature">
            <Mascot follow className="hero-mascot" label="FairTicket 吉祥物" />
            {featured ? (
              <FeaturedTicket e={featured} />
            ) : (
              <div className="hero-ticket-slot" aria-hidden />
            )}
          </div>
        </div>
        <ul className="tags wrap" aria-label="FairTicket 的功能">
          {TAGS.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </section>

      <section className="fair wrap" aria-label="怎麼做到公平">
        <article className="fair-part">
          <Fingerprint size={40} strokeWidth={1.5} aria-hidden />
          <h2>一人一次機會</h2>
          <p>用 ME ID 實名登記，開再多錢包也只算一次。</p>
        </article>
        <article className="fair-part">
          <Scale size={40} strokeWidth={1.5} aria-hidden />
          <h3>抽選、搶購都可驗證</h3>
          <p>抽選用鏈上亂數；搶購每幾秒一批，同批公平隨機，腳本快幾毫秒沒用。</p>
        </article>
        <article className="fair-part">
          <Repeat size={40} strokeWidth={1.5} aria-hidden />
          <p className="fair-big">票只能原價轉讓</p>
          <p>賣完還能排原價候補</p>
        </article>
        <article className="fair-part">
          <QrCode size={40} strokeWidth={1.5} aria-hidden />
          <h2>截圖無效的入場碼</h2>
          <p>入場碼會自動更新，截圖或轉傳都進不了場。</p>
        </article>
      </section>

      <section className="demo-band wrap">
        <h2 className="demo-title">換錢包<br />也只算一次</h2>
        <div className="hero-demo">
          <Suspense fallback={<div className="hero-demo-placeholder" />}>
            <OneIdDemo />
          </Suspense>
        </div>
      </section>

      <section ref={band} className={`events-band${lit ? " is-lit" : ""}`}>
        <div className="wrap">
          <div className="section-head" id="events">
            <h2>活動</h2>
            {data?.length > 0 && <span className="section-count">{data.length} 場</span>}
          </div>
          <ErrorBox error={error} />
          {loading && !data && <Loading />}
          {data?.length === 0 && <div className="notice">目前沒有活動。</div>}
          <div className="event-grid">
            {ordered.map((e) => <EventCard key={e.id} e={e} now={now} featured={e === featured} />)}
          </div>
        </div>
      </section>

      <PhotoCredits events={data} />
    </div>
  );
}

function FeaturedTicket({ e }) {
  const ref = useRef(null);
  return (
    <Link ref={ref} to={`/e/${e.id}`} className="hero-ticket" onClick={() => markFlip(e.id, ref.current)} aria-label={`${e.meta?.title || `活動 #${e.id}`} 活動頁`}>
      <Ticket
        title={e.meta?.title || `活動 #${e.id}`} start={e.startTime} venue={e.meta?.venue}
        zone={e.zones?.length > 1 ? `${e.zones.length} 個票區` : zoneInfo(e.meta, e, 0).name}
        seat={e.mode === "batch" ? "電腦配位" : "抽選"} holder="你的名字" ribbon={e.mode === "batch" ? "搶購" : "抽選"} poster={posterSrc(e.meta?.poster_url)}
      />
    </Link>
  );
}

function EventCard({ e, now, featured }) {
  const ref = useRef(null);
  useFlipIn(e.id, ref);
  const d = new Date(e.startTime * 1000);
  const odds = e.entrants > 0 ? Math.min(100, Math.round((e.supply / e.entrants) * 100)) : null;
  const poster = posterSrc(e.meta?.poster_url);
  return (
    <Link ref={ref} to={`/e/${e.id}`} className={`event-card${featured ? " featured" : ""}`} onClick={() => markFlip(e.id, ref.current)}>
      <div className={`event-poster${poster ? "" : " is-empty"}`}>
        {poster ? <img src={poster} alt="" loading="lazy" decoding="async" /> : <Mascot className="event-poster-mascot" />}
        <div className="event-tags"><ModeBadge ev={e} /><StatusBadge ev={e} /></div>
      </div>
      <div className="event-date">
        <span className="date-d">{d.getDate()}</span>
        <span className="date-m">{d.getMonth() + 1} 月<br />{d.toLocaleString("zh-TW", { weekday: "short" })}</span>
      </div>
      <div className="event-main">
        <h3>{e.meta?.title || `活動 #${e.id}`}</h3>
        <p className="event-meta">
          {e.meta?.venue && <span>{e.meta.venue}</span>}
          <span>{d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })} 開始</span>
        </p>
      </div>
      {e.mode === "batch" ? <BatchFacts e={e} now={now} /> : (
        <div className="event-facts">
          <span><b>{priceRange(e)}</b></span>
          <span>共 {e.supply} 張</span>
          <span>{e.entrants} 人登記</span>
          {e.status === "Registering" && odds !== null && <span>中選率約 {odds}%</span>}
          {e.status === "Registering" && (e.regEnd > now ? <span className="badge brand">{fmtCountdown(e.regEnd - now)} 後截止</span> : <span className="badge warn">已截止，等待抽選</span>)}
          {e.status === "Created" && <span className="badge">{fmtCountdown(e.regStart - now)} 後開放</span>}
        </div>
      )}
    </Link>
  );
}

function BatchFacts({ e, now }) {
  const left = e.supply - e.sold;
  const soldOutZones = e.zones.filter((z) => zoneStock(z).key === "soldout").length;
  return (
    <div className="event-facts">
      <span><b>{priceRange(e)}</b></span>
      <span>{e.zones.length} 個票區</span>
      {now < e.regStart ? (
        <span className="badge brand">{fmtCountdown(e.regStart - now)} 後開賣</span>
      ) : left > 0 && now < e.regEnd ? (
        <span>剩 {left} 張{soldOutZones > 0 && `（${soldOutZones} 區已售完）`}</span>
      ) : (
        <span>售完可排候補</span>
      )}
    </div>
  );
}

/** 照片出處：主視覺＋列表裡用到的示範海報 */
function PhotoCredits({ events }) {
  const used = [...new Map((events || []).map((e) => posterCredit(e.meta?.poster_url)).filter(Boolean).map((p) => [p.url, p])).values()];
  return (
    <p className="photo-credit wrap">
      照片：<a href={HERO_PHOTO.href} target="_blank" rel="noreferrer">{HERO_PHOTO.by}</a>（{HERO_PHOTO.license}）
      {used.map((p) => <span key={p.url}>、<a href={p.href} target="_blank" rel="noreferrer">{p.by}</a>（{p.license}）</span>)}
      ，皆來自 Wikimedia Commons。
    </p>
  );
}
