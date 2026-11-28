// 實體票券：左邊主圖（舞台燈漸層、角花、外框線、斜角緞帶）＋中間打孔撕線＋右邊存根（持票人、區／座號、票號、條碼）
// flip：點票券正面翻到背面（查票 QR code＋操作），再點背面翻回來；tilt：跟著滑鼠傾斜，表面反光跟著移動
import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { UserRound } from "lucide-react";
import Mascot from "./Mascot";
import { useTilt } from "../lib/motion";

const pad = (n) => String(n).padStart(2, "0");
const FLIP_MS = 1100; // 翻面時間，與 styles.css 的 .tk-flip.is-turning 一致

/** 條碼：由票號決定粗細（同一張票每次都一樣），只是票面裝飾，入場用的是入場碼 */
function Barcode({ seed }) {
  let s = Math.imul(Number(seed) || 7, 2654435761) >>> 0;
  const bars = [];
  let x = 0;
  while (x < 118) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0; // 32 位元整數運算，避免浮點溢位
    const w = 1 + ((s >>> 8) % 3);
    if ((s >>> 4) % 4 !== 0) bars.push(<rect key={x} x={x} width={w} height="28" />);
    x += w + 1 + ((s >>> 12) % 2);
  }
  return <svg className="tk-barcode" viewBox="0 0 120 28" preserveAspectRatio="none" aria-hidden>{bars}</svg>;
}

export default function Ticket({
  title, start, venue, zone, seat, tokenId, holder, ribbon, color, poster, mood = "idle",
  flip = false, tilt = true, back = null, compact = false,
}) {
  const [flipped, setFlipped] = useState(false);
  // 翻面期間用固定的慢速轉場（is-turning），不被滑鼠傾斜的 0.12 秒轉場蓋掉；時間與 styles.css 的 .is-turning 一致
  const [turning, setTurning] = useState(false);
  const turnTimer = useRef(null);
  useEffect(() => () => clearTimeout(turnTimer.current), []);
  const t = useTilt(10);
  const tiltProps = tilt ? t : {};
  const d = start ? new Date(start * 1000) : null;
  const turn = () => {
    setFlipped((f) => !f);
    setTurning(true);
    clearTimeout(turnTimer.current);
    turnTimer.current = setTimeout(() => setTurning(false), FLIP_MS);
  };
  // 點票面任何地方都翻面；背面的連結與按鈕照常作用，不觸發翻面
  const toggle = (e) => {
    if (!flip || e.target.closest("a, button")) return;
    turn();
  };
  const onKey = (e) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    turn();
  };
  // 點擊掛在外層：翻到背面後，3D 旋轉的票面有一塊點擊會落在外層而不是背面（2026-11-28 瀏覽器實測背面左側點了翻不回來）
  const faceProps = (label) => (flip ? { onKeyDown: onKey, tabIndex: 0, "aria-label": label } : {});
  const no = tokenId != null ? `No.${String(tokenId).padStart(6, "0")}` : "No.——";

  return (
    <div className={`tk-wrap${compact ? " is-compact" : ""}`}>
      <div className={`tk-tilt${tilt ? " tilt" : ""}`} {...tiltProps}>
        <div className={`tk-flip${flipped ? " is-flipped" : ""}${turning ? " is-turning" : ""}`} onClick={flip ? toggle : undefined}>
          <article className="tk tk-front" style={color ? { "--zone": color } : undefined}
            {...faceProps(`${title || "票券"}，點一下翻到背面`)} aria-hidden={flipped || undefined} inert={flipped ? "" : undefined}>
            <div className={`tk-main${poster ? " has-art" : ""}`}>
              {poster && <img className="tk-art" src={poster} alt="" loading="lazy" decoding="async" />}
              <span className="tk-corner tl" aria-hidden /><span className="tk-corner tr" aria-hidden />
              <span className="tk-corner bl" aria-hidden /><span className="tk-corner br" aria-hidden />
              {ribbon && <span className="tk-ribbon">{ribbon}</span>}
              <span className="tk-brand" aria-hidden>FAIRTICKET</span>
              <h3 className="tk-title">{title}</h3>
              {d && (
                <p className="tk-when">
                  <span className="tk-day">{pad(d.getMonth() + 1)}.{pad(d.getDate())}</span>
                  <span className="tk-time">{d.toLocaleString("zh-TW", { weekday: "short" })} {pad(d.getHours())}:{pad(d.getMinutes())}</span>
                </p>
              )}
              {venue && <p className="tk-venue">{venue}</p>}
              {!poster && <Mascot mood={mood} className="tk-mascot" />}
            </div>
            <div className="tk-perf" aria-hidden />
            <div className="tk-stub">
              <div className="tk-holder">
                <span className="tk-photo" aria-hidden><UserRound size={30} strokeWidth={1.5} /></span>
                <span className="tk-holder-name">{holder || "持票人"}</span>
              </div>
              <dl className="tk-fields">
                <div><dt>區</dt><dd>{zone || "—"}</dd></div>
                <div><dt>座號</dt><dd>{seat || "配位"}</dd></div>
              </dl>
              <span className="tk-no">{no}</span>
              <Barcode seed={tokenId ?? title?.length} />
            </div>
            <i className="tk-glare" aria-hidden />
          </article>
          {flip && (
            <div className="tk tk-back" {...faceProps("票券背面，點一下翻回正面")} aria-hidden={!flipped || undefined} inert={!flipped ? "" : undefined}>
              <div className="tk-back-body">{back}</div>
              {tokenId != null && (
                <figure className="tk-back-qr">
                  <QRCodeSVG value={`${location.origin}/check/${tokenId}`} size={84} bgColor="#ffffff" fgColor="#1f0d05" marginSize={2} />
                  <figcaption>查票碼：驗真用，不能入場</figcaption>
                </figure>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
