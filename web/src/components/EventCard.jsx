// 活動列（首頁、瀏覽活動頁共用）：像節目單一場一列——日期、海報縮圖、名稱與場地、票價與售票狀態
import { useRef } from "react";
import { Link } from "react-router-dom";
import { fmtCountdown, priceRange, zoneStock } from "../lib/chain";
import { categoryLabel } from "../lib/categories";
import { markFlip, useFlipIn } from "../lib/motion";
import { posterSrc } from "../data/photos";
import { ModeBadge, StatusBadge } from "./ui";
import Mascot from "./Mascot";

export default function EventCard({ e, now }) {
  const ref = useRef(null);
  useFlipIn(e.id, ref);
  const d = new Date(e.startTime * 1000);
  const poster = posterSrc(e.meta?.poster_url);
  return (
    <Link ref={ref} to={`/e/${e.id}`} className="event-row" onClick={() => markFlip(e.id, ref.current)}>
      <div className="er-date">
        <span className="er-d">{d.getMonth() + 1}/{d.getDate()}</span>
        <span className="er-w">{d.toLocaleString("zh-TW", { weekday: "short" })} {d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
      </div>
      <div className="er-thumb">
        {poster ? <img src={poster} alt="" loading="lazy" decoding="async" /> : <Mascot className="er-mascot" />}
      </div>
      <div className="er-main">
        <p className="er-kind">
          {e.meta?.category && <span className="er-cat">{categoryLabel(e.meta.category)}</span>}
          <ModeBadge ev={e} /><StatusBadge ev={e} />
        </p>
        <h3>{e.meta?.title || `活動 #${e.id}`}</h3>
        {e.meta?.venue && <p className="er-venue">{e.meta.venue}</p>}
      </div>
      {e.mode === "batch" ? <BatchFacts e={e} now={now} /> : <LotteryFacts e={e} now={now} />}
    </Link>
  );
}

function LotteryFacts({ e, now }) {
  const odds = e.entrants > 0 ? Math.min(100, Math.round((e.supply / e.entrants) * 100)) : null;
  return (
    <div className="er-facts">
      <b>{priceRange(e)}</b>
      <span>共 {e.supply} 張，{e.entrants} 人登記</span>
      {e.status === "Registering" && odds !== null && <span>中選率約 {odds}%</span>}
      {e.status === "Registering" && (e.regEnd > now ? <span className="er-hot">{fmtCountdown(e.regEnd - now)} 後截止</span> : <span>已截止，等待抽選</span>)}
      {e.status === "Created" && <span className="er-hot">{fmtCountdown(e.regStart - now)} 後開放</span>}
    </div>
  );
}

function BatchFacts({ e, now }) {
  const left = e.supply - e.sold;
  const soldOutZones = e.zones.filter((z) => zoneStock(z).key === "soldout").length;
  return (
    <div className="er-facts">
      <b>{priceRange(e)}</b>
      <span>{e.zones.length} 個票區</span>
      {now < e.regStart ? (
        <span className="er-hot">{fmtCountdown(e.regStart - now)} 後開賣</span>
      ) : left > 0 && now < e.regEnd ? (
        <span>剩 {left} 張{soldOutZones > 0 && `（${soldOutZones} 區已售完）`}</span>
      ) : (
        <span>售完可排候補</span>
      )}
    </div>
  );
}
