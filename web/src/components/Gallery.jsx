// 活動相簿：橫向可滑動的縮圖列，點了用對話框看大圖（左右鍵切換、Esc 關閉）
import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { posterSrc } from "../data/photos";

export default function Gallery({ images, title }) {
  const dlg = useRef(null);
  const [i, setI] = useState(0);
  if (!images?.length) return null;
  const n = images.length;
  const show = (k) => { setI(k); dlg.current?.showModal(); };
  const step = (d) => setI((k) => (k + d + n) % n);
  return (
    <>
      <div className="gallery-strip">
        {images.map((u, k) => (
          <button key={k} type="button" className="gallery-item" onClick={() => show(k)} aria-label={`看大圖：第 ${k + 1} 張，共 ${n} 張`}>
            <img src={posterSrc(u)} alt="" loading="lazy" decoding="async" />
          </button>
        ))}
      </div>
      <dialog ref={dlg} className="lightbox" aria-label={`${title}相簿`}
        onClick={(e) => { if (e.target === dlg.current) dlg.current.close(); }}
        onKeyDown={(e) => { if (e.key === "ArrowLeft") step(-1); if (e.key === "ArrowRight") step(1); }}>
        <img src={posterSrc(images[i])} alt={`${title}相簿第 ${i + 1} 張`} />
        <div className="lightbox-bar">
          <button type="button" className="btn small ghost" onClick={() => step(-1)} disabled={n < 2} aria-label="上一張"><ChevronLeft size={18} aria-hidden /></button>
          <span className="num">{i + 1} / {n}</span>
          <button type="button" className="btn small ghost" onClick={() => step(1)} disabled={n < 2} aria-label="下一張"><ChevronRight size={18} aria-hidden /></button>
          <button type="button" className="btn small ghost lightbox-close" onClick={() => dlg.current?.close()} aria-label="關閉"><X size={18} aria-hidden /></button>
        </div>
      </dialog>
    </>
  );
}
