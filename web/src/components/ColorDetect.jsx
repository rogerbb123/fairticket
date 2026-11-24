// 建立活動：依座位圖顏色建立價位（顏色分析在瀏覽器裡跑，見 lib/seatColors.js）。
// 一種顏色 = 一個價位；圖上有幾塊就預設幾個小區（區名先用 A1-A15、B1-B20…，再改成圖上的名稱），分區方式預設「系統配區」。
// 只是建議：票價與張數留空，主辦方要自己填；套用前可以勾掉不是票區的顏色、調整小區數。
import { useState } from "react";
import { Palette } from "lucide-react";
import { detectSeatColors } from "../lib/seatColors";
import { usePreview } from "./MediaFields";
import { newTier } from "./TierEditor";

const letter = (k) => (k < 26 ? String.fromCharCode(65 + k) : `P${k + 1}-`);

export default function ColorDetect({ image, count, onApply, notify }) {
  const src = usePreview(image);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState(null);

  async function run() {
    if (!src) return;
    setBusy(true);
    try {
      const res = await detectSeatColors(src);
      if (!res.length) return notify("error", "座位圖上找不到有顏色的區塊，請手動新增價位");
      setFound(res.map((t) => ({ ...t, on: true, parts: t.blocks })));
    } catch (e) {
      notify("error", e.message || "座位圖分析失敗");
    } finally {
      setBusy(false);
    }
  }

  const set = (i, patch) => setFound((ts) => ts.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const chosen = (found || []).filter((t) => t.on);

  function apply() {
    const tiers = chosen.map((t, k) => newTier(k, {
      name: `價位 ${k + 1}`, color: t.color,
      areas: t.parts > 1 ? `${letter(k)}1-${letter(k)}${t.parts}` : "",
    }));
    onApply(tiers);
    setFound(null);
    notify("success", `已建立 ${tiers.length} 個價位，請填寫名稱、票價與每區張數，並把區名改成座位圖上的名稱`);
  }

  return (
    <div className="color-detect">
      <button type="button" className="btn small ghost press" disabled={!src || busy} onClick={run}>
        <Palette size={16} aria-hidden />{busy ? "分析座位圖中…" : "依座位圖顏色建立價位"}
      </button>
      {found && (
        <div className="cd-result">
          <p className="small">偵測到 {found.length} 種顏色（依圖上位置由上到下）。每種顏色當一個價位：勾掉不是票區的顏色，再確認每個價位有幾個小區。</p>
          <ul className="cd-list">
            {found.map((t, i) => (
              <li key={t.color} className={t.on ? "" : "is-off"}>
                <label className="check">
                  <input type="checkbox" checked={t.on} onChange={(e) => set(i, { on: e.target.checked })} />
                  <i style={{ background: t.color }} aria-hidden />
                  <span>圖上 {t.blocks} 塊</span>
                </label>
                <label className="cd-parts small">小區
                  <input type="number" min="1" max="300" value={t.parts} disabled={!t.on}
                    onChange={(e) => set(i, { parts: Math.max(1, Math.min(300, Math.floor(Number(e.target.value) || 1))) })} />
                  個
                </label>
              </li>
            ))}
          </ul>
          <div className="row">
            <button type="button" className="btn small press" disabled={!chosen.length} onClick={apply}>建立 {chosen.length} 個價位（取代目前 {count} 個）</button>
            <button type="button" className="btn small ghost" onClick={() => setFound(null)}>取消</button>
          </div>
          <p className="hint">每個價位預設「系統配區」：粉絲只選價位，合約只多 1 個票區。要讓粉絲自己挑區的價位，再改成「粉絲挑區」。顏色分析只在你的瀏覽器裡進行，圖片不會送到別的地方。</p>
        </div>
      )}
    </div>
  );
}
