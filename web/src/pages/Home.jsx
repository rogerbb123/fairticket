// F1 首頁：價值主張＋一人一票示意動畫＋活動列表
import { lazy, Suspense } from "react";
import { Link } from "react-router-dom";
import { Fingerprint, QrCode, Scale } from "lucide-react";
import { useApp, useLoad, useNow } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { fmtCountdown, loadAllEvents, priceRange, zoneStock } from "../lib/chain";
import { ErrorBox, Loading, ModeBadge, StatusBadge } from "../components/ui";

// 動畫元件較大，延後載入，不拖慢活動列表
const OneIdDemo = lazy(() => import("../stageshow/OneIdDemo"));

const POINTS = [
  { icon: Fingerprint, title: "一人一次機會", text: "用 ME ID 實名登記，開再多錢包也只算一次。" },
  { icon: Scale, title: "抽選、搶購都可驗證", text: "抽選用鏈上亂數；搶購每幾秒一批，同批公平隨機，腳本快幾毫秒沒用。" },
  { icon: QrCode, title: "截圖無效的入場碼", text: "入場碼會自動更新，截圖或轉傳都進不了場。" },
];

export default function Home() {
  const { contract } = useApp();
  const now = useNow();
  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const meta = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    return events.map((e) => ({ ...e, meta: meta[e.id] })).reverse();
  });

  return (
    <div className="page home">
      <section className="hero">
        {/* 海報：整頁唯一大膽的地方，其餘維持安靜 */}
        <div className="hero-poster">
          <h1 className="hero-title">買票公平，<br />黃牛搶不到。</h1>
          <p className="hero-lead">主辦方可以選擇抽選或分批搶購。不管哪一種，一個真人就只有一份額度，票只能原價轉讓，賣完還能排原價候補。</p>
          <span className="sticker" aria-hidden>一人<br />一票</span>
        </div>
        <div className="hero-demo">
          <Suspense fallback={<div className="hero-demo-placeholder" />}>
            <OneIdDemo />
          </Suspense>
        </div>
        <ul className="points">
          {POINTS.map(({ icon: Icon, title, text }, i) => (
            <li key={title}>
              <span className={`point-icon tone-${i}`}><Icon size={18} strokeWidth={2.25} /></span>
              <div>
                <b>{title}</b>
                <p>{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <div className="section-head">
        <h2>活動</h2>
        {data?.length > 0 && <span className="muted small">{data.length} 場</span>}
      </div>
      <ErrorBox error={error} />
      {loading && !data && <Loading />}
      {data?.length === 0 && <div className="notice">目前沒有活動。</div>}
      <div className="event-list">
        {data?.map((e) => <EventCard key={e.id} e={e} now={now} />)}
      </div>
    </div>
  );
}

function EventCard({ e, now }) {
  const d = new Date(e.startTime * 1000);
  const odds = e.entrants > 0 ? Math.min(100, Math.round((e.supply / e.entrants) * 100)) : null;
  return (
    <Link to={`/e/${e.id}`} className={`event-card tone-${e.id % 3}`}>
      <div className="date-block" aria-hidden>
        <span className="date-m">{d.getMonth() + 1} 月</span>
        <span className="date-d">{d.getDate()}</span>
      </div>
      <div className="event-body">
        <div className="event-top">
          <h3>{e.meta?.title || `活動 #${e.id}`}</h3>
          <div className="row" style={{ gap: 6, flexWrap: "nowrap" }}><ModeBadge ev={e} /><StatusBadge ev={e} /></div>
        </div>
        <p className="event-meta">
          {e.meta?.venue && <>{e.meta.venue} · </>}
          {d.toLocaleString("zh-TW", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}
        </p>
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
      </div>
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
