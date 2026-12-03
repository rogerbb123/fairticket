// 活動列表（首頁、瀏覽活動頁、導覽列搜尋共用）：鏈上活動＋鏈下活動資訊，新的在前。
// 導覽列搜尋與頁面常在幾秒內各讀一次，這裡快取 15 秒。
import { useApp, useLoad } from "./app";
import { listEventMeta } from "./api";
import { loadAllEvents } from "./chain";
import { categoryLabel } from "./categories";

let cache = { at: 0, promise: null };

export function loadEventList(contract, maxAge = 15000) {
  if (cache.promise && Date.now() - cache.at < maxAge) return cache.promise;
  const promise = Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]).then(([events, metas]) => {
    const meta = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    return events.map((e) => ({ ...e, meta: meta[e.id] })).reverse();
  });
  promise.catch(() => { if (cache.promise === promise) cache = { at: 0, promise: null }; });
  cache = { at: Date.now(), promise };
  return promise;
}

/** 頁面用：資料更新（tick）時重新讀取，不吃快取 */
export function useEventList() {
  const { contract } = useApp();
  return useLoad(() => loadEventList(contract, 0));
}

/** 現在可以登記或購買 */
export const isOpen = (e, now) => eventPhase(e, now) === "open";

/** 瀏覽用的售票階段：open 開放中、soon 即將開放、past 已截止（含售完、取消） */
export function eventPhase(e, now) {
  if (e.status === "Cancelled") return "past";
  if (e.mode === "batch") {
    if (now < e.regStart) return "soon";
    return now < e.regEnd && e.sold < e.supply ? "open" : "past";
  }
  if (e.status === "Created") return "soon";
  return e.status === "Registering" && e.regEnd > now ? "open" : "past";
}

export const PHASES = [
  { key: "open", label: "開放中" },
  { key: "soon", label: "即將開放" },
  { key: "past", label: "已截止" },
];

const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");

/** 搜尋活動名稱、場地、主辦單位、分類 */
export function matchEvent(e, q) {
  const k = norm(q);
  if (!k) return true;
  const m = e.meta || {};
  // 沒填的欄位要略過，不然會變成字串 "undefined"，搜 f、u、n 都會找到
  return norm([m.title || `活動 #${e.id}`, m.venue, m.organizer_name, m.category && categoryLabel(m.category)].filter(Boolean).join(" ")).includes(k);
}

/** 開放中、即將開放的依開演時間由近到遠；已截止的放最後、新的在前 */
export function byPhase(now) {
  const rank = { open: 0, soon: 1, past: 2 };
  return (a, b) => {
    const pa = eventPhase(a, now), pb = eventPhase(b, now);
    if (pa !== pb) return rank[pa] - rank[pb];
    return pa === "past" ? b.startTime - a.startTime : a.startTime - b.startTime;
  };
}
