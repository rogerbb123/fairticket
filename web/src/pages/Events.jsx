// F8 瀏覽活動：搜尋（名稱、場地、主辦單位）＋分類＋售票階段篩選；條件都放在網址（?q=&cat=&phase=），可以分享、上一頁回得來
import { useSearchParams } from "react-router-dom";
import { Search } from "lucide-react";
import { useNow } from "../lib/app";
import { byPhase, eventPhase, matchEvent, PHASES, useEventList } from "../lib/events";
import { CATEGORIES } from "../lib/categories";
import { ErrorBox, Loading } from "../components/ui";
import EventCard from "../components/EventCard";

export default function Events() {
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") || "";
  const cat = params.get("cat") || "";
  const phase = params.get("phase") || "";
  const setParam = (k, v) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v); else p.delete(k);
    setParams(p, { replace: true });
  };
  const { data, error, loading } = useEventList();

  const found = (data || []).filter((e) => matchEvent(e, q));
  // 沒選分類的舊活動算在「其他」
  const inCat = (e, c) => !c || (e.meta?.category || "other") === c;
  const inPhase = (e, ph) => !ph || eventPhase(e, now) === ph;
  const catCount = (c) => found.filter((e) => inCat(e, c) && inPhase(e, phase)).length;
  const phaseCount = (ph) => found.filter((e) => inCat(e, cat) && inPhase(e, ph)).length;
  const shown = found.filter((e) => inCat(e, cat) && inPhase(e, phase)).sort(byPhase(now));
  const filtered = !!(q || cat || phase);

  return (
    <div className="page wide events-page">
      <header className="events-head">
        <h1>所有活動</h1>
        {data && <span className="section-count">{filtered ? `${shown.length} / ${data.length} 場` : `${data.length} 場`}</span>}
      </header>

      <div className="events-filters">
        <label className="zsearch events-q">
          <Search size={16} aria-hidden />
          <input type="search" value={q} onChange={(e) => setParam("q", e.target.value)} placeholder="搜尋活動名稱、場地、主辦單位" aria-label="搜尋活動" />
        </label>
        <div className="cat-chips" role="group" aria-label="分類">
          <button type="button" className="cat-chip press" aria-pressed={!cat} onClick={() => setParam("cat", "")}>全部</button>
          {CATEGORIES.map((c) => {
            const n = catCount(c.key);
            return (
              <button key={c.key} type="button" className="cat-chip press" aria-pressed={cat === c.key} disabled={!n && cat !== c.key}
                onClick={() => setParam("cat", cat === c.key ? "" : c.key)}>
                {c.label}<span className="cat-n">{n}</span>
              </button>
            );
          })}
        </div>
        <div className="segmented" role="group" aria-label="售票狀態">
          <button type="button" className={!phase ? "on" : ""} aria-pressed={!phase} onClick={() => setParam("phase", "")}>全部</button>
          {PHASES.map((p) => (
            <button key={p.key} type="button" className={phase === p.key ? "on" : ""} aria-pressed={phase === p.key} onClick={() => setParam("phase", p.key)}>
              {p.label}（{phaseCount(p.key)}）
            </button>
          ))}
        </div>
      </div>

      <ErrorBox error={error} />
      {loading && !data && <Loading />}
      {data && !shown.length && (
        <div className="notice events-empty">
          <span>{q ? `找不到「${q}」的活動。` : "這個條件下目前沒有活動。"}</span>
          {filtered && <button type="button" className="btn small ghost press" onClick={() => setParams({}, { replace: true })}>清除搜尋與篩選</button>}
        </div>
      )}
      <div className="event-list">
        {shown.map((e) => <EventCard key={e.id} e={e} now={now} />)}
      </div>
    </div>
  );
}
