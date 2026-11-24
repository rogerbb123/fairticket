// 實體票券：左邊主圖（舞台燈漸層、角花、外框線、斜角緞帶）＋中間打孔撕線＋右邊存根（持票人、區／座號、票號、條碼）
// flip：點票券或「翻面」按鈕 3D 翻到背面（查票 QR code＋操作）；tilt：跟著滑鼠傾斜，表面反光跟著移動
import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { RotateCw, UserRound } from "lucide-react";
import Mascot from "./Mascot";
import { useTilt } from "../lib/motion";

const pad = (n) => String(n).padStart(2, "0");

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
  const t = useTilt(10);
  const tiltProps = tilt ? t : {};
  const d = start ? new Date(start * 1000) : null;
  const toggle = () => flip && setFlipped((f) => !f);
  const no = tokenId != null ? `No.${String(tokenId).padStart(6, "0")}` : "No.——";

  return (
    <div className={`tk-wrap${compact ? " is-compact" : ""}`}>
      <div className={`tk-tilt${tilt ? " tilt" : ""}`} {...tiltProps}>
        <div className={`tk-flip${flipped ? " is-flipped" : ""}`}>
          <article className="tk tk-front" style={color ? { "--zone": color } : undefined} onClick={toggle}
            aria-hidden={flipped || undefined} inert={flipped ? "" : undefined}>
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
            <div className="tk tk-back" aria-hidden={!flipped || undefined} inert={!flipped ? "" : undefined}>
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
      {flip && (
        <button type="button" className="btn small ghost press tk-flipbtn" onClick={() => setFlipped((f) => !f)} aria-pressed={flipped}>
          <RotateCw size={16} strokeWidth={2} aria-hidden />{flipped ? "翻回正面" : "翻到背面"}
        </button>
      )}
    </div>
  );
}
