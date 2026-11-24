// 導覽列的活動搜尋：打字時列出符合的活動（名稱、場地、主辦單位、分類），點了直接到活動頁；
// Enter 沒選項目時到「全部活動」看所有結果。第一次聚焦才讀活動列表。
import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search } from "lucide-react";
import { useApp } from "../lib/app";
import { loadEventList, matchEvent } from "../lib/events";
import { fmtTime } from "../lib/chain";
import { posterSrc } from "../data/photos";

const MAX_HITS = 6;

export default function EventSearch() {
  const { contract } = useApp();
  const nav = useNavigate();
  const id = useId();
  const box = useRef(null);
  const [q, setQ] = useState("");
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const load = () => { if (!list) loadEventList(contract).then(setList, () => setList([])); };
  const all = q.trim() && list ? list.filter((e) => matchEvent(e, q)) : [];
  const hits = all.slice(0, MAX_HITS);
  const items = all.length ? hits.length + 1 : 0; // 最後一項是「看全部結果」
  const shown = open && !!q.trim();

  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const go = (path) => { setOpen(false); setQ(""); setActive(-1); nav(path); };
  const goAll = () => q.trim() && go(`/events?q=${encodeURIComponent(q.trim())}`);

  function onKey(e) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!items) return;
      e.preventDefault();
      setOpen(true);
      setActive((a) => (e.key === "ArrowDown" ? (a + 1) % items : (a - 1 + items) % items));
    } else if (e.key === "Escape") {
      setOpen(false);
      setActive(-1);
    }
  }

  return (
    <form ref={box} role="search" className="esearch" onSubmit={(e) => {
      e.preventDefault();
      if (active >= 0 && active < hits.length) go(`/e/${hits[active].id}`);
      else goAll();
    }}>
      <Search size={16} aria-hidden className="esearch-icon" />
      <input type="search" role="combobox" aria-label="搜尋活動" placeholder="搜尋活動、場地、主辦單位"
        aria-expanded={shown} aria-controls={`${id}-list`} aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? `${id}-${active}` : undefined}
        value={q} onFocus={() => { load(); setOpen(true); }} onKeyDown={onKey}
        onChange={(e) => { setQ(e.target.value); setActive(-1); setOpen(true); load(); }} />
      {shown && (
        <ul id={`${id}-list`} role="listbox" className="esearch-list" aria-label="搜尋結果">
          {!list && <li className="esearch-note">載入活動中…</li>}
          {list && !hits.length && <li className="esearch-note">找不到「{q.trim()}」，換個關鍵字試試。</li>}
          {hits.map((e, i) => {
            const poster = posterSrc(e.meta?.poster_url);
            return (
              <li key={e.id} id={`${id}-${i}`} role="option" aria-selected={i === active} className="esearch-hit"
                onPointerDown={(ev) => ev.preventDefault()} onClick={() => go(`/e/${e.id}`)}>
                {poster ? <img src={poster} alt="" /> : <span className="esearch-thumb" aria-hidden />}
                <span className="esearch-text">
                  <b>{e.meta?.title || `活動 #${e.id}`}</b>
                  <small><span>{fmtTime(e.startTime)}</span>{e.meta?.venue && <span>{e.meta.venue}</span>}</small>
                </span>
              </li>
            );
          })}
          {all.length > 0 && (
            <li id={`${id}-${hits.length}`} role="option" aria-selected={active === hits.length} className="esearch-all"
              onPointerDown={(ev) => ev.preventDefault()} onClick={goAll}>
              看全部 {all.length} 筆結果
            </li>
          )}
        </ul>
      )}
    </form>
  );
}
