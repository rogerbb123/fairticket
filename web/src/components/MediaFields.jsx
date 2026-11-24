// 主辦方後台：活動圖片（海報、座位圖）與 KKTIX 式分段文案。建立活動與「編輯活動資訊」共用。
// 選好的檔案先留在瀏覽器（File），按儲存時才逐張上傳（每張一次錢包簽章），拿到網址後再存活動資訊。
import { useEffect, useRef, useState } from "react";
import { ImagePlus, Trash2, X } from "lucide-react";
import { IMAGE_MAX_BYTES, IMAGE_TYPES, imageUrl, uploadEventImage } from "../lib/api";

export const SECTION_PRESETS = ["演出陣容", "活動流程", "交通資訊", "場地說明"];
const MAX_SECTIONS = 6, MAX_IMAGES = 4;
export const MAX_GALLERY = 12; // 活動相簿（與 pass-service 一致）

/** 檔案或網址 → 可以顯示的網址（檔案用暫時的 blob 網址） */
export function usePreview(value) {
  // 暫時網址在 effect 裡建立、在清除時作廢（開發模式會掛載兩次，用 useMemo 建立的網址會先被作廢而顯示不出來）
  const [blob, setBlob] = useState("");
  useEffect(() => {
    if (!(value instanceof File)) { setBlob(""); return undefined; }
    const u = URL.createObjectURL(value);
    setBlob(u);
    return () => URL.revokeObjectURL(u);
  }, [value]);
  return value instanceof File ? blob : imageUrl(value);
}

function checkFile(file, notify) {
  if (!IMAGE_TYPES.includes(file.type)) { notify?.("error", "圖片格式不支援，請用 JPG、PNG 或 WebP"); return false; }
  if (file.size > IMAGE_MAX_BYTES) { notify?.("error", "圖片太大，請小於 5MB"); return false; }
  return true;
}

/** 單張圖片：拖放或選檔、預覽、移除；也可以直接貼 https 網址 */
export function ImagePicker({ label, hint, value, onChange, notify, wide = false }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const preview = usePreview(value);
  const pick = (file) => file && checkFile(file, notify) && onChange(file);
  return (
    <div className="field">
      <label>{label}</label>
      <div className={`img-pick${wide ? " is-wide" : ""}${over ? " is-over" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files?.[0]); }}>
        {preview ? <img src={preview} alt={`${label}預覽`} /> : <span className="img-pick-empty"><ImagePlus size={28} strokeWidth={1.5} aria-hidden />拖放圖片到這裡</span>}
      </div>
      <div className="row img-pick-actions">
        <button type="button" className="btn small ghost press" onClick={() => input.current?.click()}>{preview ? "換一張" : "選擇圖片"}</button>
        {preview && <button type="button" className="btn small ghost press" onClick={() => onChange("")}><Trash2 size={15} aria-hidden />移除</button>}
        <input ref={input} type="file" accept={IMAGE_TYPES.join(",")} hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      <input className="img-pick-url" value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value)} maxLength={500}
        placeholder="或貼上圖片網址 https://…" aria-label={`${label}網址`} />
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

function Thumb({ value, onRemove, label }) {
  const url = usePreview(value);
  return (
    <span className="sec-thumb">
      <img src={url} alt={label} />
      <button type="button" onClick={onRemove} aria-label={`移除${label}`}><X size={14} aria-hidden /></button>
    </span>
  );
}

/** 分段文案：每段一個標題、純文字、最多 4 張圖 */
export function SectionsEditor({ value, onChange, notify }) {
  const files = useRef(null);
  const [target, setTarget] = useState(0);
  const set = (i, patch) => onChange(value.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const used = new Set(value.map((s) => s.title));
  return (
    <div className="field">
      <label>分段介紹（選填）</label>
      <div className="sec-list">
        {value.map((s, i) => (
          <div className="sec-edit" key={i}>
            <div className="row between">
              <input className="sec-title" value={s.title} onChange={(e) => set(i, { title: e.target.value })} maxLength={20} aria-label={`第 ${i + 1} 段標題`} />
              <button type="button" className="btn small ghost press" onClick={() => onChange(value.filter((_, j) => j !== i))}>刪除這段</button>
            </div>
            <textarea value={s.text} onChange={(e) => set(i, { text: e.target.value })} maxLength={3000} aria-label={`${s.title || `第 ${i + 1} 段`}內容`}
              placeholder={s.title === "演出陣容" ? "例如：吉他社、熱舞社、街舞社…每組一行" : s.title === "交通資訊" ? "例如：捷運某某站 2 號出口步行 5 分鐘" : ""} />
            <div className="sec-images">
              {s.images.map((img, k) => (
                <Thumb key={k} value={img} label={`${s.title}圖片 ${k + 1}`} onRemove={() => set(i, { images: s.images.filter((_, m) => m !== k) })} />
              ))}
              {s.images.length < MAX_IMAGES && (
                <button type="button" className="sec-add-img press" onClick={() => { setTarget(i); files.current?.click(); }}>
                  <ImagePlus size={20} strokeWidth={1.5} aria-hidden />加圖片
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {value.length < MAX_SECTIONS && (
        <div className="row sec-presets">
          <span className="small muted">新增段落：</span>
          {SECTION_PRESETS.filter((p) => !used.has(p)).map((p) => (
            <button key={p} type="button" className="btn small ghost press" onClick={() => onChange([...value, { title: p, text: "", images: [] }])}>{p}</button>
          ))}
          <button type="button" className="btn small ghost press" onClick={() => onChange([...value, { title: "其他", text: "", images: [] }])}>自訂</button>
        </div>
      )}
      <input ref={files} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={(e) => {
        const picked = [...(e.target.files || [])].filter((f) => checkFile(f, notify));
        e.target.value = "";
        const s = value[target];
        if (s && picked.length) set(target, { images: [...s.images, ...picked].slice(0, MAX_IMAGES) });
      }} />
      <div className="hint">只接受純文字（換行會保留）。每段最多 4 張圖，每張 5MB 以內。</div>
    </div>
  );
}

/** 活動相簿：場地、舞台、往年照片，最多 12 張；活動頁排成可左右滑的相簿 */
export function GalleryEditor({ value, onChange, notify }) {
  const files = useRef(null);
  return (
    <div className="field">
      <label>活動相簿（選填）</label>
      <div className="sec-images gallery-edit">
        {value.map((img, k) => (
          <Thumb key={typeof img === "string" ? img : `${img.name}-${k}`} value={img} label={`相簿圖片 ${k + 1}`} onRemove={() => onChange(value.filter((_, m) => m !== k))} />
        ))}
        {value.length < MAX_GALLERY && (
          <button type="button" className="sec-add-img press" onClick={() => files.current?.click()}>
            <ImagePlus size={20} strokeWidth={1.5} aria-hidden />加圖片
          </button>
        )}
      </div>
      <input ref={files} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={(e) => {
        const picked = [...(e.target.files || [])].filter((f) => checkFile(f, notify));
        e.target.value = "";
        if (picked.length) onChange([...value, ...picked].slice(0, MAX_GALLERY));
      }} />
      <div className="hint">場地、舞台、往年活動的照片，最多 {MAX_GALLERY} 張，每張 5MB 以內。粉絲在活動頁點了可以看大圖。</div>
    </div>
  );
}

/** 儲存前把還在瀏覽器裡的圖片上傳，換成網址；空白段落不送 */
export async function resolveMedia(signer, eventId, { poster, seatmap, sections, gallery }) {
  const up = async (v) => (v instanceof File ? uploadEventImage(signer, eventId, v) : (v || "").trim());
  const out = { poster_url: await up(poster), seatmap_url: await up(seatmap), sections: [], gallery: [] };
  for (const img of gallery || []) {
    const u = await up(img);
    if (u) out.gallery.push(u);
  }
  for (const s of sections || []) {
    const images = [];
    for (const img of s.images) images.push(await up(img));
    if (s.title.trim() && (s.text.trim() || images.length)) out.sections.push({ title: s.title.trim(), text: s.text, images });
  }
  return out;
}

/** 前端先檢查網址格式，避免簽完章才被服務拒絕 */
export const badImageUrl = (v) => typeof v === "string" && v.trim() !== "" && !/^https:\/\/\S+$/.test(v.trim()) && !v.startsWith("/v1/images/") && !/^\/seatmaps\/[a-z0-9-]+\.(svg|png|webp)$/.test(v.trim());
