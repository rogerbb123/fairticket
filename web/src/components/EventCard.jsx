// 活動列（首頁、瀏覽活動頁共用）：一場活動一張橫的票——左邊海報（類別・售票方式・場地、名稱），撕線右邊的票根寫日期、售票狀態、票價
import { useRef } from "react";
import { Link } from "react-router-dom";
import { fmtCountdown, priceRange, saleState } from "../lib/chain";
import { categoryLabel } from "../lib/categories";
import { STATUS_LABEL } from "../lib/config";
import { markFlip, useFlipIn } from "../lib/motion";
import { posterSrc } from "../data/photos";
import Mascot from "./Mascot";

export default function EventCard({ e, now }) {
  const ref = useRef(null);
  useFlipIn(e.id, ref);
  const d = new Date(e.startTime * 1000);
  const poster = posterSrc(e.meta?.poster_url);
  const st = rowStatus(e, now);
  const kind = [e.meta?.category && categoryLabel(e.meta.category), e.mode === "batch" ? "分批搶購" : "抽選", e.meta?.venue].filter(Boolean).join("・");
  return (
    <Link ref={ref} to={`/e/${e.id}`} className={`event-row${st.ended ? " is-ended" : ""}`} onClick={() => markFlip(e.id, ref.current)}>
      <div className="er-art">
        {poster ? <img src={poster} alt="" loading="lazy" decoding="async" /> : <Mascot className="er-mascot" />}
        <div className="er-main">
          <p className="er-kind">{kind}</p>
          <h3>{e.meta?.title || `活動 #${e.id}`}</h3>
        </div>
      </div>
      <div className="er-stub">
        <p className="er-date">
          <span className="er-d">{d.getMonth() + 1}/{d.getDate()}</span>
          <span className="er-w">{d.toLocaleString("zh-TW", { weekday: "short" })} {d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
        </p>
        <p className={`er-status ${st.tone}`}><span aria-hidden>{st.icon}</span> {st.text}</p>
        <p className="er-price"><b>{priceRange(e)}</b> <span>{e.mode === "batch" ? `${e.zones.length} 個票區` : `共 ${e.supply} 張，${e.entrants} 人登記`}</span></p>
      </div>
    </Link>
  );
}

/** 票根上的售票狀態：符號＋文字（不只靠顏色分辨） */
function rowStatus(e, now) {
  if (e.mode === "batch") {
    const sale = saleState(e, now);
    if (sale.key === "upcoming") return { icon: "○", text: `${fmtCountdown(e.regStart - now)} 後開賣`, tone: "soon" };
    if (sale.key === "selling") return { icon: "●", text: `販售中・剩 ${e.supply - e.sold} 張`, tone: "ok" };
    if (sale.key === "soldout") return { icon: "■", text: now < e.startTime ? "已售完・可候補" : "已售完", tone: "", ended: true };
    if (sale.key === "cancelled") return { icon: "✕", text: "已取消", tone: "bad", ended: true };
    return { icon: "■", text: "已停售", tone: "", ended: true };
  }
  if (e.status === "Cancelled") return { icon: "✕", text: "已取消", tone: "bad", ended: true };
  if (e.status === "Created") return { icon: "○", text: `${fmtCountdown(e.regStart - now)} 後開放登記`, tone: "soon" };
  if (e.status === "Registering") return e.regEnd > now ? { icon: "◐", text: `登記中・${fmtCountdown(e.regEnd - now)} 後截止`, tone: "lottery" } : { icon: "◐", text: "已截止，等待抽選", tone: "lottery" };
  return { icon: "●", text: STATUS_LABEL[e.status] || e.status, tone: "", ended: now >= e.startTime };
}
