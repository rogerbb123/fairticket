// 活動票根卡片（首頁、瀏覽活動頁共用）：上半海報、下半日期與售票狀態
import { useRef } from "react";
import { Link } from "react-router-dom";
import { fmtCountdown, priceRange, zoneStock } from "../lib/chain";
import { categoryLabel } from "../lib/categories";
import { markFlip, useFlipIn } from "../lib/motion";
import { posterSrc } from "../data/photos";
import { ModeBadge, StatusBadge } from "./ui";
import Mascot from "./Mascot";

export default function EventCard({ e, now, featured }) {
  const ref = useRef(null);
  useFlipIn(e.id, ref);
  const d = new Date(e.startTime * 1000);
  const odds = e.entrants > 0 ? Math.min(100, Math.round((e.supply / e.entrants) * 100)) : null;
  const poster = posterSrc(e.meta?.poster_url);
  return (
    <Link ref={ref} to={`/e/${e.id}`} className={`event-card${featured ? " featured" : ""}`} onClick={() => markFlip(e.id, ref.current)}>
      <div className={`event-poster${poster ? "" : " is-empty"}`}>
        {poster ? <img src={poster} alt="" loading="lazy" decoding="async" /> : <Mascot className="event-poster-mascot" />}
        <div className="event-tags">{e.meta?.category && <span className="badge cat">{categoryLabel(e.meta.category)}</span>}<ModeBadge ev={e} /><StatusBadge ev={e} /></div>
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

