// 建立活動：以「價位」為單位設定票區。每個價位填名稱、票價、顏色，小區用範圍一次輸入（A1-A13, M1-M13），
// 每區張數先統一、需要時再個別調整；分區方式選「系統配區」（合約 1 個票區、依序配到各小區）或「粉絲挑區」（每區一個票區）。
import { useState } from "react";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { areaSummary, chainZoneCount, parseAreas, tierAreas } from "../lib/tiers";

export const TIER_COLORS = ["#ff5a1f", "#ffb347", "#f5c400", "#0f8a5f", "#c2410c", "#8c6a55", "#e0607e", "#3d7fc4"];
export const newTier = (i, patch = {}) => ({
  name: "", price: "", color: TIER_COLORS[i % TIER_COLORS.length], split: "auto", areas: "", seats: "", custom: {}, ...patch,
});

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString("zh-TW") : "?");

export default function TierEditor({ tiers, onChange, isBatch, max }) {
  const set = (i, patch) => onChange(tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const count = chainZoneCount(tiers);
  return (
    <div className="tier-editor">
      {tiers.map((t, i) => <TierCard key={i} t={t} i={i} set={(p) => set(i, p)} isBatch={isBatch}
        onRemove={tiers.length > 1 ? () => onChange(tiers.filter((_, j) => j !== i)) : null} />)}
      <div className="tier-foot">
        <button type="button" className="btn small ghost press" onClick={() => onChange([...tiers, newTier(tiers.length)])}><Plus size={16} aria-hidden />新增價位</button>
        <span className={`small${count > max ? " tier-over" : " muted"}`}>合約票區 {count} 個（上限 {max}）</span>
      </div>
    </div>
  );
}

function TierCard({ t, i, set, isBatch, onRemove }) {
  const [open, setOpen] = useState(false);
  const names = parseAreas(t.areas);
  const areas = tierAreas(t);
  const total = areas ? areas.reduce((s, a) => s + a.seats, 0) : Number(t.seats);
  const id = `tier-${i}`;
  return (
    <fieldset className="tier-card" style={{ "--zone": t.color }}>
      <legend className="sr-only">價位 {i + 1}</legend>
      <div className="tier-row">
        <input type="color" aria-label="顏色" value={t.color} onChange={(e) => set({ color: e.target.value })} />
        <input aria-label="價位名稱" value={t.name} onChange={(e) => set({ name: e.target.value })} maxLength={20} placeholder="價位名稱，例如搖滾區" />
        <input aria-label="票價（MEC）" inputMode="decimal" value={t.price} onChange={(e) => set({ price: e.target.value })} placeholder="票價 MEC" />
        {onRemove ? <button type="button" className="btn small ghost" aria-label={`刪除價位 ${t.name || i + 1}`} onClick={onRemove}><Trash2 size={16} /></button> : <span />}
      </div>

      <div className="field tier-areas">
        <label htmlFor={`${id}-areas`}>小區（選填）</label>
        <input id={`${id}-areas`} value={t.areas} onChange={(e) => set({ areas: e.target.value })} placeholder="字頭不同就分開寫，例如 A1-A6, Y1-Y6, R1-R6, M1-M6、看台東" />
        {names.length > 0 && <div className="hint">共 {names.length} 區：{areaSummary(names, false)}</div>}
      </div>

      {names.length > 0 && (
        <div className="tier-split" role="radiogroup" aria-label="分區方式">
          <button type="button" role="radio" aria-checked={t.split !== "pick"} className={`tier-opt${t.split !== "pick" ? " on" : ""}`} onClick={() => set({ split: "auto" })}>
            <b>系統配區</b><span>粉絲只選價位，系統依序配到各區（合約 1 個票區，適合看台）</span>
          </button>
          <button type="button" role="radio" aria-checked={t.split === "pick"} className={`tier-opt${t.split === "pick" ? " on" : ""}`} onClick={() => set({ split: "pick" })}>
            <b>粉絲挑區</b><span>每一區分開賣，粉絲自己選（合約 {names.length} 個票區，適合搖滾區分左右）</span>
          </button>
        </div>
      )}

      <div className="tier-seats">
        <label className="small" htmlFor={`${id}-seats`}>{names.length ? "每區張數" : "張數"}</label>
        <input id={`${id}-seats`} type="number" min="1" value={t.seats} onChange={(e) => set({ seats: e.target.value })} placeholder="張數" />
        <span className="small muted">共 {fmt(total)} 張</span>
        {names.length > 1 && (
          <button type="button" className="btn small ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            個別調整<ChevronDown size={14} aria-hidden className={open ? "rot" : ""} />
          </button>
        )}
      </div>
      {open && names.length > 1 && (
        <div className="tier-custom">
          {names.map((n) => (
            <label key={n} className="small">{n}
              <input type="number" min="1" value={t.custom?.[n] ?? ""} placeholder={t.seats || "張數"}
                onChange={(e) => set({ custom: { ...t.custom, [n]: e.target.value } })} />
            </label>
          ))}
        </div>
      )}

      <div className="tier-flags">
        <label className="check"><input type="checkbox" checked={!!t.obstructed} onChange={(e) => set({ obstructed: e.target.checked })} /><span>視線部分受限</span></label>
        {isBatch && <label className="check"><input type="checkbox" checked={!!t.accessible} onChange={(e) => set({ accessible: e.target.checked })} /><span>無障礙席（需無障礙資格，本人＋1 位陪同）</span></label>}
      </div>
      {t.obstructed && (
        <input className="zone-obs-note" aria-label={`${t.name || "這個價位"}視線受限說明`} value={t.note || ""} onChange={(e) => set({ note: e.target.value })} maxLength={80}
          placeholder="說明哪裡被擋，例如：後排被音控台遮擋，看不到舞台右側" />
      )}
    </fieldset>
  );
}
