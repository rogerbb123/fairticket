// F1 首頁：主視覺（一人一票示意動畫）＋特色拼貼＋活動列表
import { lazy, Suspense } from "react";
import { Link } from "react-router-dom";
import { Fingerprint, QrCode, Scale } from "lucide-react";
import { useApp, useLoad, useNow } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { fmtCountdown, loadAllEvents, priceRange, zoneStock } from "../lib/chain";
import { ErrorBox, Loading, ModeBadge, StatusBadge } from "../components/ui";

// 動畫元件較大，延後載入，不拖慢活動列表
const OneIdDemo = lazy(() => import("../stageshow/OneIdDemo"));

const TAGS = ["實名登記", "鏈上亂數抽選", "分批搶購", "電腦配位", "原價轉讓", "原價候補", "會更新的入場碼", "離線驗票", "手續費代付"];

/** 現在可以登記或購買的活動 */
const isOpen = (e, now) =>
  e.mode === "batch" ? now >= e.regStart && now < e.regEnd && e.sold < e.supply : e.status === "Registering" && e.regEnd > now;

export default function Home() {
  const { contract } = useApp();
  const now = useNow();
  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const meta = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    return events.map((e) => ({ ...e, meta: meta[e.id] })).reverse();
  });

  // 主打：第一場開放中的活動（沒有就用最新一場），排在最前面放大
  const featured = data?.find((e) => isOpen(e, now)) || data?.[0];
  const ordered = featured ? [featured, ...data.filter((e) => e !== featured)] : [];

  return (
    <div className="page home">
      <section className="hero">
        <span className="hero-ghost" aria-hidden>FAIRTICKET</span>
        <div className="hero-grid">
          <div className="hero-copy">
            <h1 className="hero-title">買票公平，<br />黃牛搶不到。</h1>
            <p className="hero-lead">主辦方可以選擇抽選或分批搶購。不管哪一種，一個真人就只有一份額度，票只能原價轉讓，賣完還能排原價候補。</p>
            <div className="hero-cta">
              <a className="btn" href="#events">看現在的活動</a>
              <Link className="btn ghost" to="/check">查一張票</Link>
            </div>
          </div>
          <div className="hero-demo">
            <Suspense fallback={<div className="hero-demo-placeholder" />}>
              <OneIdDemo />
            </Suspense>
            <span className="hero-chip" aria-hidden><Fingerprint size={18} strokeWidth={2.25} />換錢包也只算一次</span>
          </div>
        </div>
      </section>

      <ul className="tags" aria-label="FairTicket 的功能">
        {TAGS.map((t) => <li key={t}>{t}</li>)}
      </ul>

      <section className="bento" aria-label="怎麼做到公平">
        <article className="tile tile-id">
          <h2>一人<br />一次機會</h2>
          <p>用 ME ID 實名登記，開再多錢包也只算一次。</p>
          <div className="tile-orb" aria-hidden><Fingerprint size={132} strokeWidth={1} /></div>
        </article>
        <article className="tile tile-fair">
          <Scale size={52} strokeWidth={1.5} aria-hidden />
          <div className="tile-inset">
            <h3>抽選、搶購都可驗證</h3>
            <p>抽選用鏈上亂數；搶購每幾秒一批，同批公平隨機，腳本快幾毫秒沒用。</p>
          </div>
        </article>
        <article className="tile tile-resale">
          <p>票只能原價轉讓</p>
          <p>賣完還能排原價候補</p>
        </article>
        <article className="tile tile-code">
          <h2>截圖無效的<br />入場碼</h2>
          <div className="code-mock" aria-hidden>
            <QrCode size={92} strokeWidth={1.25} />
            <i />
          </div>
          <p>入場碼會自動更新，截圖或轉傳都進不了場。</p>
        </article>
      </section>

      <div className="section-head" id="events">
        <h2>活動</h2>
        {data?.length > 0 && <span className="muted">{data.length} 場</span>}
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Loading />}
      {data?.length === 0 && <div className="notice">目前沒有活動。</div>}
      <div className="event-grid">
        {ordered.map((e) => <EventCard key={e.id} e={e} now={now} featured={e === featured} />)}
      </div>
    </div>
  );
}

function EventCard({ e, now, featured }) {
  const d = new Date(e.startTime * 1000);
  const odds = e.entrants > 0 ? Math.min(100, Math.round((e.supply / e.entrants) * 100)) : null;
  return (
    <Link to={`/e/${e.id}`} className={`event-card${featured ? " featured" : ""}`}>
      <div className="event-date">
        <span className="date-d">{d.getDate()}</span>
        <span className="date-m">{d.getMonth() + 1} 月<br />{d.toLocaleString("zh-TW", { weekday: "short" })}</span>
      </div>
      <div className="event-main">
        <div className="event-tags"><ModeBadge ev={e} /><StatusBadge ev={e} /></div>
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
