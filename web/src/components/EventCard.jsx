// 活動列（首頁、瀏覽活動頁共用）：一場活動一張橫的票——左邊是同一張海報模糊鋪底＋完整的 16:9 海報縮圖與名稱，撕線右邊的票根寫日期、售票狀態、票價與下一步
import { useRef } from "react";
import { Link } from "react-router-dom";
import { priceRange, saleState } from "../lib/chain";
import { categoryLabel } from "../lib/categories";
import { STATUS_LABEL } from "../lib/config";
import { markFlip, useFlipIn, useTilt } from "../lib/motion";
import { posterSrc } from "../data/photos";
import Mascot from "./Mascot";

export default function EventCard({ e, now, eager = false }) {
  const load = eager ? "eager" : "lazy"; // 首頁第一排一進來就看得到，不要等捲動才載入海報
  const ref = useRef(null);
  useFlipIn(e.id, ref);
  const tilt = useTilt(2); // 橫的票很寬，只傾斜一點點
  const d = new Date(e.startTime * 1000);
  const poster = posterSrc(e.meta?.poster_url);
  const st = rowStatus(e, now);
  const kind = [e.meta?.category && categoryLabel(e.meta.category), e.mode === "batch" ? "分批搶購" : "抽選", e.meta?.venue].filter(Boolean).join("・");
  return (
    <div className="tiltable" {...tilt}>
    <Link ref={ref} to={`/e/${e.id}`} className={`event-row tilt-target${st.ended ? " is-ended" : ""}`} onClick={() => markFlip(e.id, ref.current)}>
      <div className="er-art">
        {poster && <img className="er-bg" src={poster} alt="" loading={load} decoding="async" />}
        <div className="er-thumb">{poster ? <img src={poster} alt="" loading={load} decoding="async" /> : <Mascot className="er-mascot" />}</div>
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
        <span className="er-cta">{st.cta} <i className="arrow" aria-hidden>→</i></span>
      </div>
      <i className="tk-glare" aria-hidden />
    </Link>
    </div>
  );
}

/** 票根上的售票狀態：符號＋文字（不只靠顏色分辨） */
function rowStatus(e, now) {
  if (e.mode === "batch") {
    const sale = saleState(e, now);
    if (sale.key === "upcoming") return { icon: "○", text: `${roughCountdown(e.regStart - now)}後開賣`, tone: "soon", cta: "查看開賣資訊" };
    if (sale.key === "selling") return { icon: "●", text: `販售中・剩 ${e.supply - e.sold} 張`, tone: "ok", cta: "立即搶購" };
    if (sale.key === "soldout") return now < e.startTime ? { icon: "■", text: "已售完・可候補", tone: "", ended: true, cta: "加入候補" } : { icon: "■", text: "已售完", tone: "", ended: true, cta: "查看活動" };
    if (sale.key === "cancelled") return { icon: "✕", text: "已取消", tone: "bad", ended: true, cta: "查看活動" };
    return { icon: "■", text: "已停售", tone: "", ended: true, cta: "查看活動" };
  }
  if (e.status === "Cancelled") return { icon: "✕", text: "已取消", tone: "bad", ended: true, cta: "查看活動" };
  if (e.status === "Created") return { icon: "○", text: `${roughCountdown(e.regStart - now)}後開放登記`, tone: "soon", cta: "查看活動" };
  if (e.status === "Registering") return e.regEnd > now ? { icon: "◐", text: `登記中・${roughCountdown(e.regEnd - now)}後截止`, tone: "lottery", cta: "前往登記" } : { icon: "◐", text: "已截止，等待抽選", tone: "lottery", cta: "查看活動" };
  return { icon: "●", text: STATUS_LABEL[e.status] || e.status, tone: "", ended: now >= e.startTime, cta: "查看活動" };
}

/** 票根很窄，倒數只寫到最大的單位（3 天、18 小時、25 分），不寫到秒，免得斷成兩行 */
function roughCountdown(sec) {
  if (sec >= 86400) return `${Math.floor(sec / 86400)} 天`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)} 小時`;
  return `${Math.max(1, Math.floor(sec / 60))} 分鐘`;
}
