// 票區設定以「價位」為單位（主辦方後台）：每個價位底下有幾個小區，分區方式二選一
//   auto（系統配區）：整個價位在合約裡是 1 個票區，座號依序配到各小區（第 1～200 號是 A1 區…）；小區清單存在活動資訊 areas
//   pick（粉絲挑區）：每個小區是合約裡的一個票區，粉絲自己選；活動資訊記 tier（屬於哪個價位）
// 合約只看到攤平後的票區（價格、張數、無障礙），這裡負責價位 ⇄ 票區的轉換與檢查。

export const MAX_AREAS = 300; // 一個價位最多幾個小區
export const NAME_MAX = 20;

/** 「A1-A13, M1-M13、看台東」→ ["A1",…,"A13","M1",…,"M13","看台東"]；G01-G27 會保留補零 */
export function parseAreas(text) {
  const out = [];
  for (const raw of String(text || "").split(/[,，、;；\n]+/)) {
    const tok = raw.trim();
    if (!tok) continue;
    const m = tok.match(/^(.*?)(\d+)\s*[-~～–—]\s*(\D*?)(\d+)(\D*)$/);
    if (m && (!m[3] || m[3] === m[1])) {
      const [, pre, a, , b, post] = m;
      const from = Number(a), to = Number(b);
      if (to >= from && to - from < MAX_AREAS) {
        const width = a.startsWith("0") ? a.length : 0;
        for (let n = from; n <= to; n++) out.push(`${pre}${String(n).padStart(width, "0")}${post}`);
        continue;
      }
    }
    out.push(tok);
  }
  return [...new Set(out)].slice(0, MAX_AREAS);
}

/** 一個價位的小區與各自張數（沒填小區時是 null：整個價位一個區） */
export function tierAreas(t) {
  const names = parseAreas(t.areas);
  if (!names.length) return null;
  return names.map((name) => {
    const v = t.custom?.[name];
    return { name, seats: Number(v !== undefined && v !== "" ? v : t.seats) };
  });
}

/** 合約要建立幾個票區 */
export const chainZoneCount = (tiers) => tiers.reduce((s, t) => {
  const areas = tierAreas(t);
  return s + (areas && t.split === "pick" ? areas.length : 1);
}, 0);

/** 價位 → 攤平的票區：[{ name, tier?, areas?, price, supply, color, accessible, obstructed, note }] */
export function tiersToZones(tiers) {
  const zones = [];
  for (const t of tiers) {
    const base = { price: t.price, color: t.color, accessible: !!t.accessible, obstructed: !!t.obstructed, note: t.note || "" };
    const areas = tierAreas(t);
    if (!areas) zones.push({ ...base, name: t.name.trim(), supply: Number(t.seats) });
    else if (t.split === "pick") for (const a of areas) zones.push({ ...base, name: a.name, tier: t.name.trim(), supply: a.seats });
    else zones.push({ ...base, name: t.name.trim(), supply: areas.reduce((s, a) => s + a.seats, 0), areas });
  }
  return zones;
}

/** 送出前的檢查；回傳錯誤訊息或 null */
export function checkTiers(tiers, max) {
  if (!tiers.length) return "至少要有一個價位";
  for (const t of tiers) {
    const label = t.name.trim() || "未命名的價位";
    if (!t.name.trim()) return "請填寫每個價位的名稱";
    if (t.name.trim().length > NAME_MAX) return `「${label}」名稱太長（最多 ${NAME_MAX} 字）`;
    if (String(t.price ?? "").trim() === "") return `請填寫「${label}」的票價`;
    if (t.obstructed && !(t.note || "").trim()) return `「${label}」視線受限，請說明哪裡被擋`;
    const areas = tierAreas(t);
    if (areas) {
      const long = areas.find((a) => a.name.length > NAME_MAX);
      if (long) return `「${label}」的區名「${long.name}」太長（最多 ${NAME_MAX} 字）`;
      const bad = areas.find((a) => !(Number.isInteger(a.seats) && a.seats > 0));
      if (bad) return `「${label}」的「${bad.name}」張數要是大於 0 的整數`;
    } else if (!(Number.isInteger(Number(t.seats)) && Number(t.seats) > 0)) return `「${label}」的張數要是大於 0 的整數`;
  }
  const n = chainZoneCount(tiers);
  if (n > max) return max < 254
    ? `抽選最多 ${max} 個票區，目前「粉絲挑區」展開後有 ${n} 個；請把部分價位改成「系統配區」，或改用分批搶購`
    : `最多 ${max} 個票區，目前「粉絲挑區」展開後有 ${n} 個；請把部分價位改成「系統配區」`;
  return null;
}

/** 系統配區的座號 → 小區與區內座號（座號從 1 開始依序配） */
export function areaOfSeat(areas, seat) {
  let n = Number(seat);
  for (const a of areas || []) {
    if (n <= a.seats) return { area: a.name, seat: n };
    n -= a.seats;
  }
  return null;
}

/**
 * 小區摘要：連號合併成範圍，字頭不同的分開寫，例如「A1-A6、Y1-Y6、R1-R6、M1-M6（24 區）」；
 * 超過 4 段時列前三段和最後一段。withCount=false 時不附區數（呼叫端自己寫了區數）。
 */
export function areaSummary(names, withCount = true) {
  if (!names?.length) return "";
  const runs = [];
  for (const name of names) {
    const m = name.match(/^(.*?)(\d+)(\D*)$/);
    const last = runs[runs.length - 1];
    if (m && last && last.pre === m[1] && last.post === m[3] && Number(m[2]) === last.to + 1
      && String(last.to + 1).padStart(last.pad, "0") === m[2]) {
      last.to += 1;
      last.end = name;
      continue;
    }
    runs.push(m
      ? { pre: m[1], post: m[3], pad: m[2].startsWith("0") ? m[2].length : 0, to: Number(m[2]), start: name, end: name }
      : { start: name, end: name });
  }
  const segs = runs.map((r) => (r.start === r.end ? r.start : `${r.start}-${r.end}`));
  const text = segs.length <= 4 ? segs.join("、") : `${segs.slice(0, 3).join("、")}…${segs[segs.length - 1]}`;
  return withCount && names.length > segs.length ? `${text}（${names.length} 區）` : text;
}
