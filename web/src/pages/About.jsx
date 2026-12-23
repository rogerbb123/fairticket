// F9 平台資訊：網站特色（原本放在首頁的價值主張、功能標籤、公平說明、一人一票示意動畫）
import { lazy, Suspense, useRef } from "react";
import { Link } from "react-router-dom";
import { useNow } from "../lib/app";
import { zoneInfo } from "../lib/chain";
import { isOpen, useEventList } from "../lib/events";
import Mascot from "../components/Mascot";
import Ticket from "../components/Ticket";
import { markFlip, useReveal } from "../lib/motion";
import { ALL_CREDITS, posterSrc } from "../data/photos";

// 動畫元件較大，延後載入
const OneIdDemo = lazy(() => import("../stageshow/OneIdDemo"));

const TAGS = ["實名登記", "鏈上亂數抽選", "分批搶購", "電腦配位", "原價轉讓", "原價候補", "會更新的入場碼", "離線驗票", "手續費代付"];

export default function About() {
  const now = useNow();
  const { data } = useEventList();
  const named = data?.filter((e) => e.meta?.title); // 沒填名稱的活動不拿來當範例票券
  const featured = named?.find((e) => isOpen(e, now)) || named?.[0];
  const fair = useReveal();
  const band = useReveal();

  return (
    <div className="page about">
      <section className="hero">
        <img className="hero-photo" src="/hero-crowd.webp" alt="" width="1280" height="854" fetchpriority="high" />
        <div className="hero-grid wrap">
          <div className="hero-copy">
            <h1 className="hero-title">買票公平，<br />黃牛搶不到。</h1>
            <p className="hero-lead">主辦方可以選擇抽選或分批搶購。不管哪一種，一個真人就只有一份額度，票只能原價轉讓，賣完還能排原價候補。</p>
            <div className="hero-cta">
              <Link className="btn press" to="/events">看現在的活動</Link>
              <Link className="btn ghost on-photo press" to="/check">查一張票</Link>
              <Link className="btn ghost on-photo press" to="/lab">當一次黃牛試試</Link>
            </div>
          </div>
          <div className="hero-feature">
            <Mascot follow className="hero-mascot" label="FairTicket 吉祥物" />
            {featured ? <FeaturedTicket e={featured} /> : <div className="hero-ticket-slot" aria-hidden />}
          </div>
        </div>
        <ul className="tags wrap" aria-label="FairTicket 的功能">
          {TAGS.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </section>

      <section ref={fair} className="fair wrap" aria-label="怎麼做到公平">
        <article className="fair-part">
          <h2>一人一次機會</h2>
          <p>用 ME ID 實名登記，開再多錢包也只算一次。</p>
        </article>
        <article className="fair-part">
          <h2>抽選、搶購都可驗證</h2>
          <p>抽選用鏈上亂數；搶購每幾秒一批，同批公平隨機，腳本快幾毫秒沒用。</p>
        </article>
        <article className="fair-part">
          <h2>票只能原價轉讓</h2>
          <p>賣完還能排原價候補，釋出的票依序配給候補的人。</p>
        </article>
        <article className="fair-part">
          <h2>截圖很快就失效的入場碼</h2>
          <p>入場碼每 30 秒更新，截圖或轉傳的碼約 1 分鐘內就失效，不能事先截好給別人用。</p>
        </article>
      </section>

      <section ref={band} className="demo-band wrap">
        <h2 className="demo-title">換錢包<br />也只算一次</h2>
        <div className="hero-demo">
          <Suspense fallback={<div className="hero-demo-placeholder" />}>
            <OneIdDemo />
          </Suspense>
        </div>
      </section>

      <p className="photo-credit wrap">
        照片：{ALL_CREDITS.map((p, k) => (
          <span key={p.href}>{k > 0 && "、"}<a href={p.href} target="_blank" rel="noreferrer">{p.by}</a>（{p.license}）</span>
        ))}，皆來自 Wikimedia Commons。
      </p>
    </div>
  );
}

function FeaturedTicket({ e }) {
  const ref = useRef(null);
  return (
    <Link ref={ref} to={`/e/${e.id}`} className="hero-ticket" onClick={() => markFlip(e.id, ref.current)} aria-label={`${e.meta?.title || `活動 #${e.id}`} 活動頁`}>
      <Ticket
        title={e.meta?.title || `活動 #${e.id}`} start={e.startTime} venue={e.meta?.venue}
        zone={e.zones?.length > 1 ? `${e.zones.length} 個票區` : zoneInfo(e.meta, e, 0).name}
        seat={e.mode === "batch" ? "電腦配位" : "抽選"} holder="實名持票人" ribbon={e.mode === "batch" ? "搶購" : "抽選"} poster={posterSrc(e.meta?.poster_url)}
      />
    </Link>
  );
}
