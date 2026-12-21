// 座位圖與「請選擇區域」：選區在價位卡上點；分批搶購的自動示意圖也能直接點票區（只是捷徑，鍵盤與讀屏用價位卡）。
// 依價位分組（例如搖滾 A、搖滾 B 同一張卡），每區是卡片裡的一格；無障礙席自成一組。
// 主辦方沒有上傳座位圖時，依票價自動畫示意圖：每個價位一圈，同價位的票區左右分開。
import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { mec, zoneStock } from "../lib/chain";
import { areaSummary } from "../lib/tiers";
import { zoneAt } from "../lib/seatColors";

/** 票價高到低，同價位依票區編號 */
export const byPrice = (a, b) => (b.price > a.price ? 1 : b.price < a.price ? -1 : a.index - b.index);

/** 依價位分組（高到低）；無障礙席自成一組 */
export function priceTiers(zones) {
  const tiers = [];
  for (const z of [...zones].sort(byPrice)) {
    const key = `${z.price}:${z.accessible ? 1 : 0}`;
    let t = tiers.find((x) => x.key === key);
    if (!t) tiers.push((t = { key, price: z.price, accessible: !!z.accessible, zones: [] }));
    t.zones.push(z);
  }
  return tiers;
}

/** 組名：無障礙席；只有一區就用區名；多區取共同開頭（搖滾 A 區、搖滾 B 區 → 搖滾） */
function tierName(t) {
  if (t.accessible) return "無障礙席";
  const names = t.zones.map((z) => z.name);
  if (names.length === 1) return names[0];
  let p = names[0];
  for (const n of names) while (p && !n.startsWith(p)) p = p.slice(0, -1);
  return p.trim();
}

/** 清單順序：依價位分組，每組第一區附上組標題 */
export function tierRows(zones) {
  return priceTiers(zones).flatMap((t) => t.zones.map((z, i) => ({
    index: z.index,
    head: i === 0 ? { name: tierName(t), price: t.price, color: t.zones[0].color, count: t.zones.length } : null,
  })));
}

const SEARCH_FROM = 30; // 超過這麼多區就顯示搜尋框
const COMPACT_FROM = 12; // 同一個價位超過這麼多區，格子縮小

/**
 * 選位分組：粉絲挑區的票區依所屬價位（tier）分成一組，其他票區（含系統配區）各自一組；
 * 舊資料沒有 tier 時，依票價分組。依票價高到低排列。
 */
export function zoneGroups(items) {
  if (!items.some((z) => z.tier)) {
    return priceTiers(items).map((t) => ({ key: t.key, name: tierName(t), price: t.price, accessible: t.accessible, zones: t.zones }));
  }
  const groups = [];
  for (const z of items) {
    const key = z.tier ? `t:${z.tier}` : `z:${z.index}`;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, name: z.tier || z.name, price: z.price, accessible: !!z.accessible, zones: [] }));
    g.zones.push(z);
    if (z.price > g.price) g.price = z.price;
  }
  return groups.sort((a, b) => (b.price > a.price ? 1 : b.price < a.price ? -1 : a.zones[0].index - b.zones[0].index));
}

/**
 * 兩步選位：先選價位（一張張卡），粉絲挑區的價位再展開小區格子（含「不指定，幫我挑剩最多的區」）。
 * items：[{ index, name, color, price, accessible, tier, areas, left }]；chip(z) 回傳 { sub, tone, disabled }；groupSub(g) 是多區價位卡上的狀態文字
 */
export function ZoneCards({ items, value, onPick, chip, groupSub, label = "票區" }) {
  const [q, setQ] = useState("");
  const [openKey, setOpenKey] = useState(null); // null：自動展開目前選到的價位；"" 全部收起
  const query = q.trim().toLowerCase().replace(/\s+/g, "");
  const match = (z) => !query || `${z.tier || ""}${z.name}`.toLowerCase().replace(/\s+/g, "").includes(query);
  // 整組售完的價位排到最後，可買的區先看到（不用捲過已售完的區）
  const soldOut = (g) => g.zones.every((z) => (z.left ?? 1) <= 0);
  const groups = zoneGroups(items).map((g) => ({ ...g, shown: g.zones.filter(match) })).filter((g) => g.shown.length)
    .sort((a, b) => soldOut(a) - soldOut(b));
  return (
    <>
      {items.length > SEARCH_FROM && (
        <label className="zsearch">
          <Search size={16} aria-hidden />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`共 ${items.length} 區，輸入區名搜尋（例如 A12）`} aria-label="搜尋區名" />
        </label>
      )}
      {!groups.length && <p className="hint">找不到「{q}」，換個區名試試。</p>}
      <div className="zcards" role="group" aria-label={label}>
        {groups.map((g) => {
          const single = g.zones.length === 1;
          const z0 = g.zones[0];
          const here = g.zones.some((z) => z.index === value);
          const open = !single && (!!query || openKey === g.key || (openKey === null && here));
          const c0 = single ? chip(z0) : null;
          const sub = single
            ? (z0.areas?.length ? `系統配區：${areaSummary(z0.areas.map((a) => a.name))}` : "")
            : `${g.zones.length} 區可挑：${areaSummary(g.zones.map((z) => z.name), false)}`;
          const pickable = g.zones.filter((z) => !chip(z).disabled && (z.left ?? 0) > 0);
          const best = pickable.length ? pickable.reduce((a, b) => ((b.left ?? 0) > (a.left ?? 0) ? b : a)) : null;
          return (
            <div key={g.key} className={`zcard${here ? " has-pick" : ""}${open ? " is-open" : ""}${g.zones.length > COMPACT_FROM ? " is-compact" : ""}${c0?.tone ? ` is-${c0.tone}` : ""}`}
              style={{ "--zone": z0.color }}>
              <button type="button" className="zcard-head" disabled={single && c0.disabled}
                aria-pressed={single ? here : undefined} aria-expanded={single ? undefined : open}
                onClick={() => (single ? onPick(z0.index) : setOpenKey(open ? "" : g.key))}>
                <span className="zcard-name">{g.name}</span>
                <b>{mec(g.price)}</b>
                {sub && <small className="zcard-sub">{sub}</small>}
                <em className="zcard-status">{single ? c0.sub : groupSub?.(g)}</em>
                {!single && <ChevronDown size={18} className="zcard-chev" aria-hidden />}
              </button>
              {open && (
                <div className="zchips">
                  {best && !query && (
                    <button type="button" className="zchip zchip-any" onClick={() => onPick(best.index)}>
                      <span className="zchip-name">不指定</span>
                      <span className="zchip-sub">幫我挑剩最多的區</span>
                    </button>
                  )}
                  {g.shown.map((z) => {
                    const c = chip(z);
                    const on = value === z.index;
                    const short = g.name && z.name !== g.name && z.name.startsWith(g.name) ? z.name.slice(g.name.length).trim() || z.name : z.name;
                    return (
                      <button key={z.index} type="button" aria-pressed={on} disabled={c.disabled}
                        aria-label={`${g.name} ${z.name}，${mec(z.price)}，${c.sub}`} onClick={() => onPick(z.index)}
                        className={`zchip${on ? " on" : ""}${c.tone ? ` is-${c.tone}` : ""}`}>
                        <span className="zchip-name">{short}</span>
                        <span className="zchip-sub">{c.sub}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** zones：[{ index, name, color, price, accessible, disabled, left }]；image：座位圖網址，沒有就畫自動示意圖；onPick：點票區 */
export function SeatMap({ zones, image, value = null, onPick, always = false }) {
  // 只有一個票區又沒有座位圖時通常不畫；購票頁左欄（always）照樣畫，不讓那一欄空著
  if (!image && !(zones?.length > 1) && !(always && zones?.length)) return null;
  if (image && onPick) {
    // 點座位圖上的色塊：用顏色對應票區（只是捷徑，鍵盤與讀屏用價位卡）
    const pick = async (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const i = await zoneAt(image, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, zones);
      if (i != null) onPick(i);
    };
    return (
      <figure className="smap">
        <div className="smap-frame is-pick" onClick={pick}>
          <img src={image} alt="座位圖" loading="lazy" />
        </div>
        <figcaption className="hint">點座位圖上的區域可以直接選 · <a href={image} target="_blank" rel="noreferrer">看大圖</a></figcaption>
      </figure>
    );
  }
  if (image) {
    return (
      <figure className="smap">
        <a className="smap-frame" href={image} target="_blank" rel="noreferrer" title="開新分頁看大圖">
          <img src={image} alt="座位圖" loading="lazy" />
        </a>
      </figure>
    );
  }
  return (
    <figure className="smap">
      <AutoMap tiers={priceTiers(zones)} value={value} onPick={onPick} />
      <figcaption className="hint">示意圖</figcaption>
    </figure>
  );
}

/** 選到的區塗滿票區顏色，字色依底色深淺選黑或白 */
function inkOn(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return undefined;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#1a120b" : "#fff";
}

/**
 * 自動示意圖：舞台在上，每個價位一圈，同價位的票區把那一圈左右切開；選到的區會亮起；可點時標出熱賣中／剩幾張。
 * 每塊先往內縮再用圓角粗框撐回原大小，角就是圓的；塊與塊之間留 G 的空隙，選到的區外框畫在空隙裡，不會壓到旁邊
 */
function AutoMap({ tiers, value, onPick }) {
  const cx = 160, cy = 26, r0 = 40, n = tiers.length, G = 6, R = 4, band = Math.min(30, 120 / n);
  const rad = (d) => (d * Math.PI) / 180;
  const pt = (r, t) => [cx + r * Math.cos(t), cy - r * Math.sin(t)];
  // 內縮後的扇形：內外圈各縮 R，兩側沿弧線縮 R + G/2（換算成各自半徑上的角度），所以空隙在內外圈一樣寬
  const core = (ri, ro, a, b) => {
    const i = ri + R, o = ro - R, di = (R + G / 2) / i, dOut = (R + G / 2) / o;
    const [x1, y1] = pt(o, rad(a) + dOut), [x2, y2] = pt(o, rad(b) - dOut), [x3, y3] = pt(i, rad(b) - di), [x4, y4] = pt(i, rad(a) + di);
    return `M${x1} ${y1} A${o} ${o} 0 0 0 ${x2} ${y2} L${x3} ${y3} A${i} ${i} 0 0 1 ${x4} ${y4} Z`;
  };
  const outer = r0 + (n - 1) * (band + G) + band;
  const h = Math.ceil(cy + outer + 6);
  // 左右裁到最外圈：圈數少時兩側不會留一大片空白，圖才放得大
  // 圈多時會小於 0：往外擴，不要切掉最外圈；圈少時最多裁到 260 寬，只有一圈時才不會放得太大
  const x0 = Math.min(30, Math.floor(Math.min(110, cx - outer) - 6));
  return (
    <svg className="zmap" viewBox={`${x0} 0 ${320 - 2 * x0} ${h}`} aria-hidden>
      <rect className="zmap-stage" x="110" y="6" width="100" height="22" rx="6" />
      <text x="160" y="17" className="zmap-stage-t">舞台</text>
      {tiers.map((t, i) => {
        const ri = r0 + i * (band + G), ro = ri + band, k = t.zones.length;
        const span = 140 / k; // 200° 到 340° 是舞台下方的扇形（由左到右）
        return t.zones.map((z, j) => {
          const a = 200 + j * span, b = a + span, d = core(ri, ro, a, b);
          const [tx, ty] = pt((ri + ro) / 2, rad((a + b) / 2));
          const left = onPick && band >= 24 && z.left != null; // 圈夠寬才放第二行
          return (
            <g key={z.index} className={`zmap-zone${onPick ? "" : " is-static"}${value === z.index ? " on" : ""}${value != null && value !== z.index ? " dim" : ""}${z.disabled ? " off" : ""}`}
              style={{ "--zone": z.color, "--ink": inkOn(z.color), "--r": `${2 * R}px` }} onClick={onPick ? () => onPick(z.index) : undefined}>
              {value === z.index && <><path className="zmap-ring" d={d} /><path className="zmap-gap" d={d} /></>}
              <path d={d} />
              <text x={tx} y={left ? ty - 6 : ty} style={k > 2 ? { fontSize: "9px" } : undefined}>{z.name}</text>
              {left && <text x={tx} y={ty + 7} className="zmap-left">{zoneStock(z).label}</text>}
            </g>
          );
        });
      })}
    </svg>
  );
}
