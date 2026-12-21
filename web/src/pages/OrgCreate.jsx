// O2 建立活動（EV-1、EV-2）：主辦方選擇售票方式
//   抽選：在瀏覽器產生隨機種子，強制下載種子檔並確認已保存，才送出承諾
//   分批搶購：設定票區（名稱、價格、張數）、批次長度、開賣與停售時間；不需要種子
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { hexlify, keccak256, parseEther, ZeroHash } from "ethers";
import { useApp } from "../lib/app";
import { putEventMeta } from "../lib/api";
import { NeedAccount } from "../components/ui";
import { GalleryEditor, ImagePicker, SectionsEditor, badImageUrl, resolveMedia, usePreview } from "../components/MediaFields";
import { CATEGORIES } from "../lib/categories";
import { SeatMap } from "../components/SeatMap";
import ColorDetect from "../components/ColorDetect";
import TierEditor, { newTier } from "../components/TierEditor";
import { checkTiers, tiersToZones } from "../lib/tiers";
import Mascot from "../components/Mascot";
import { priceRange } from "../lib/chain";

const toInput = (unix) => {
  const d = new Date(unix * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromInput = (s) => Math.floor(new Date(s).getTime() / 1000);

/** 票區上限（與合約一致）：分批搶購粉絲自己挑區，最多 254 區；抽選選價位，最多 16 個 */
export const maxZones = (isBatch) => (isBatch ? 254 : 16);
const BATCH_OPTIONS = [5, 10, 15, 30, 60];
const TIME_KEYS = ["regStart", "regEnd", "revealDeadline", "startTime", "saleStart", "saleEnd", "batchStartTime"];

/** 票區的鏈下顯示資訊（名稱、顏色、視線受限揭露、所屬價位、系統配區的小區） */
export function zoneMeta(z) {
  const out = { name: z.name.trim(), color: z.color };
  if (z.obstructed) Object.assign(out, { obstructed: true, note: (z.note || "").trim() });
  if (z.tier) out.tier = z.tier;
  if (z.areas?.length) out.areas = z.areas.map((a) => ({ name: a.name, seats: Number(a.seats) }));
  return out;
}

export function downloadJson(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

export default function OrgCreate() {
  return (
    <div className="page create">
      <h1>建立活動</h1>
      <NeedAccount text="請先在右上角選擇主辦方帳號" role="主辦方">
        <Form />
      </NeedAccount>
    </div>
  );
}

function Form() {
  const { chainNow, cfg, contract, signer, send, notify, isLocal } = useApp();
  const nav = useNavigate();
  const now = useMemo(() => chainNow(), [chainNow]);
  const timeDefaults = (t) => ({
    // 抽選：建立後立即開放登記
    regStart: toInput(t), regEnd: toInput(t + 86400), revealDeadline: toInput(t + 86400 + 3600), startTime: toInput(t + 8 * 86400),
    saleStart: toInput(t + 600), saleEnd: toInput(t + 3 * 86400), batchStartTime: toInput(t + 8 * 86400),
  });
  const [mode, setMode] = useState("lottery");
  // 海報、座位圖、分段介紹：活動上鏈後才上傳（上傳要驗證主辦方就是這場活動的建立者）
  const [media, setMedia] = useState({ poster: "", seatmap: "", sections: [{ title: "演出陣容", text: "", images: [] }, { title: "交通資訊", text: "", images: [] }], gallery: [] });
  const setMediaVal = (k) => (v) => setMedia((m) => ({ ...m, [k]: v }));
  const [f, setF] = useState({
    title: "", description: "", venue: "", organizer_name: "", notice: "", category: "",
    price: "0.005", supply: "100", maxPerPerson: "1", royalty: "5", transferLimit: "1", onePerHolder: true, batchSecs: "15",
    ...timeDefaults(now),
  });
  // 以價位為單位設定；送出時攤平成合約的票區（系統配區 1 個、粉絲挑區每區 1 個）
  const [tiers, setTiers] = useState([
    newTier(0, { name: "搖滾區", price: "0.005", seats: "50" }),
    newTier(1, { name: "一般區", price: "0.003", seats: "200" }),
  ]);
  const zones = useMemo(() => tiersToZones(tiers), [tiers]);
  const [timesTouched, setTimesTouched] = useState(false);
  // 第一次畫面出現時可能還沒取得鏈上時間（本機鏈已快轉），取得後重算預設日期
  useEffect(() => {
    if (!timesTouched) setF((s) => ({ ...s, ...timeDefaults(now) }));
  }, [now, timesTouched]);
  const [seed] = useState(() => hexlify(crypto.getRandomValues(new Uint8Array(32))));
  const commit = keccak256(seed);
  const [downloaded, setDownloaded] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => {
    if (TIME_KEYS.includes(k)) setTimesTouched(true);
    const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    setF((s) => ({ ...s, [k]: v }));
  };
  const isBatch = mode === "batch";

  function download() {
    downloadJson(`fairticket-seed-${commit.slice(2, 10)}.json`, {
      app: "FairTicket", note: "開獎時需要上傳此檔。遺失將無法開獎，活動會自動取消並全額退款。請勿外流。",
      seed, seedCommit: commit, chainId: cfg.chainId, contract: cfg.contract, title: f.title, createdAt: new Date().toISOString(),
    });
    setDownloaded(true);
  }

  async function submit(e) {
    e.preventDefault();
    if (!f.title.trim()) return notify("error", "請填寫活動名稱");
    if (badImageUrl(media.poster) || badImageUrl(media.seatmap)) return notify("error", "圖片網址必須是 https:// 開頭");
    const tierErr = checkTiers(tiers, maxZones(isBatch));
    if (tierErr) return notify("error", tierErr, 8000);
    let p, chainZones;
    try {
      const common = {
        maxPerPerson: Number(f.maxPerPerson), royaltyBps: Math.round(Number(f.royalty) * 100),
        transferLimit: Number(f.transferLimit), onePerHolder: !!f.onePerHolder,
      };
      if (isBatch) {
        p = { mode: 1, ...common, batchSecs: Number(f.batchSecs), regStart: fromInput(f.saleStart), regEnd: fromInput(f.saleEnd), startTime: fromInput(f.batchStartTime), revealDeadline: 0 };
        chainZones = zones.map((z) => ({ price: parseEther(z.price || "0"), supply: Number(z.supply), accessible: !!z.accessible }));
      } else {
        p = { mode: 0, ...common, batchSecs: 0, regStart: fromInput(f.regStart), regEnd: fromInput(f.regEnd), revealDeadline: fromInput(f.revealDeadline), startTime: fromInput(f.startTime) };
        chainZones = zones.map((z) => ({ price: parseEther(z.price || "0"), supply: Number(z.supply), accessible: false }));
      }
    } catch {
      return notify("error", "票價格式不正確");
    }
    // ME Network 的付款金額必須是 0.00000001 MEC 的整數倍，否則每一筆購票都會被拒絕
    if (chainZones.some((z) => z.price % 10n ** 10n)) return notify("error", "票價最多到小數第 8 位");
    if (!(p.maxPerPerson >= 1 && p.maxPerPerson <= 10)) return notify("error", "每人限購請填 1–10 張");
    // 合約只回「資料有誤」，這裡先把合約會擋的情況講清楚
    const chainT = chainNow();
    if (p.regEnd <= chainT) {
      return notify("error", `${isBatch ? "停售" : "登記截止"}時間已經過了：鏈上目前時間是 ${toInput(chainT).replace("T", " ")}${isLocal ? "（本機鏈被快轉過）" : ""}。請按「重設為建議時間」。`, 9000);
    }
    if (!(p.royaltyBps >= 0 && p.royaltyBps <= 1000)) return notify("error", "轉讓抽成請填 0–10%");
    if (isBatch && !(p.batchSecs >= 1 && p.batchSecs <= 3600)) return notify("error", "每批間隔請填 1–3600 秒");
    if (p.regEnd <= p.regStart) return notify("error", isBatch ? "停售時間必須晚於開賣時間" : "登記截止必須晚於登記開始");
    if (!isBatch && p.revealDeadline <= p.regEnd) return notify("error", "開獎期限必須晚於登記截止");
    if (!isBatch && p.startTime < p.revealDeadline) return notify("error", "活動開始不能早於開獎期限");
    if (isBatch && p.startTime < p.regEnd) return notify("error", "活動開始不能早於停售時間");
    setBusy(true);
    const rc = await send((c) => c.createEvent(p, chainZones, isBatch ? ZeroHash : commit), { pending: "建立活動中…", success: "活動已建立" });
    setBusy(false);
    if (!rc) return;
    const created = rc.logs
      .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
      .find((l) => l?.name === "EventCreated");
    const eventId = Number(created.args.eventId);
    try {
      const uploaded = await resolveMedia(signer, eventId, media);
      await putEventMeta(signer, eventId, {
        title: f.title, description: f.description, venue: f.venue, organizer_name: f.organizer_name, notice: f.notice, category: f.category, ...uploaded,
        zones: zones.map(zoneMeta),
      });
    } catch (err) {
      notify("error", `活動已上鏈，但活動資訊儲存失敗：${err.message}。可稍後在管理頁重新儲存。`, 8000);
    }
    if (!isBatch) downloadJson(`fairticket-seed-event-${eventId}.json`, { app: "FairTicket", eventId, seed, seedCommit: commit, chainId: cfg.chainId, contract: cfg.contract, title: f.title });
    nav(`/org/${eventId}`);
  }

  return (
    <div className="create-cols">
    {/* 側邊步驟：桌機固定在左邊，點了跳到該段 */}
    <ol className="steps" aria-label="建立步驟">
      <li><a href="#s-mode">售票方式</a></li>
      <li><a href="#s-info">活動資訊</a></li>
      <li><a href="#s-zones">票區與時間</a></li>
      <li><a href="#s-rules">購買與轉讓規則</a></li>
      {!isBatch && <li><a href="#s-seed">抽選種子</a></li>}
    </ol>
    <form onSubmit={submit}>
      <div className="card" id="s-mode">
        <h2>售票方式</h2>
        <div className="mode-cards" role="radiogroup" aria-label="售票方式">
          <button type="button" role="radio" aria-checked={!isBatch} className={`mode-card${!isBatch ? " on" : ""}`} onClick={() => setMode("lottery")}>
            <b>抽選</b>
            <span>登記期間誰先誰後都一樣，截止後鏈上公開抽選。適合熱門、一票難求的活動。</span>
          </button>
          <button type="button" role="radio" aria-checked={isBatch} className={`mode-card${isBatch ? " on" : ""}`} onClick={() => setMode("batch")}>
            <b>分批搶購</b>
            <span>開賣後每幾秒一批，手快的人優先，同一批公平隨機。可設定多個票區與價位。</span>
          </button>
        </div>
      </div>

      <div className="card" id="s-info">
        <h2>活動資訊</h2>
        <div className="grid2 grid-title">
          <div className="field"><label>活動名稱</label><input value={f.title} onChange={set("title")} maxLength={80} required /></div>
          <div className="field"><label htmlFor="ev-category">分類</label>
            <select id="ev-category" value={f.category} onChange={set("category")} required>
              <option value="">請選擇</option>
              {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          </div>
        </div>
        <div className="field"><label>介紹</label><textarea value={f.description} onChange={set("description")} maxLength={2000} /></div>
        <div className="grid2">
          <div className="field"><label>地點</label><input value={f.venue} onChange={set("venue")} maxLength={120} /></div>
          <div className="field"><label>主辦單位</label><input value={f.organizer_name} onChange={set("organizer_name")} maxLength={60} /></div>
        </div>
        <div className="grid2">
          <ImagePicker label="海報（選填）" value={media.poster} onChange={setMediaVal("poster")} notify={notify} hint="首頁卡片、票券主圖、活動頁橫幅都會用這張。建議橫式 16:9。" />
          <ImagePicker label="座位圖（選填）" value={media.seatmap} onChange={setMediaVal("seatmap")} notify={notify} hint="場地的實際座位配置，活動頁會放在「請選擇區域」清單旁邊。沒有的話，會依票價自動畫示意圖。" />
        </div>
        <GalleryEditor value={media.gallery} onChange={setMediaVal("gallery")} notify={notify} />
        <SectionsEditor value={media.sections} onChange={setMediaVal("sections")} notify={notify} />
        <div className="field"><label>購票須知（選填）</label><textarea value={f.notice} onChange={set("notice")} maxLength={2000} placeholder="例如：入場需出示學生證；未滿 12 歲需家長陪同。" /></div>
        <p className="hint">圖片會在活動建立後上傳，每張需要一次錢包簽章。</p>
      </div>

      <div className="card" id="s-zones">
        <h2>票區與價格（寫入合約）</h2>
          <p className="hint">以價位設定：每個價位可以有很多小區（輸入範圍就好），選「系統配區」時粉絲只選價位、系統依序配到各區；選「粉絲挑區」時每一區分開賣。分批搶購最多 254 個合約票區、抽選最多 16 個。</p>
          {media.seatmap ? (
            <ColorDetect image={media.seatmap} count={tiers.length} notify={notify} onApply={setTiers} />
          ) : (
            <p className="hint">上傳座位圖後，可以依圖上的顏色自動建立價位。</p>
          )}
          <TierEditor tiers={tiers} onChange={setTiers} isBatch={isBatch} max={maxZones(isBatch)} />
          {!isBatch && (
            <p className="hint">{zones.length > 1 ? "多個票區：粉絲登記時填第一、第二志願，開獎時依抽選順序配位（第一志願滿了改配第二志願），配到較便宜的票區會退差額。" : "只有一個票區：粉絲直接登記抽選。"}</p>
          )}
          <hr />
          <div className="time-head">
            <span>
              鏈上目前時間 <b>{toInput(chainNow()).replace("T", " ")}</b>
              {isLocal && <span className="muted">（本機 demo 鏈按過快轉，請以這個時間為準）</span>}
            </span>
            <button type="button" className="btn small ghost" onClick={() => { setF((s) => ({ ...s, ...timeDefaults(chainNow()) })); setTimesTouched(false); }}>
              重設為建議時間
            </button>
          </div>
          {isBatch ? (
            <>
          <div className="grid2">
            <div className="field"><label>開賣時間</label><input type="datetime-local" value={f.saleStart} onChange={set("saleStart")} /></div>
            <div className="field"><label>停售時間</label><input type="datetime-local" value={f.saleEnd} onChange={set("saleEnd")} /></div>
            <div className="field">
              <label>每批幾秒</label>
              <select value={f.batchSecs} onChange={set("batchSecs")}>
                {BATCH_OPTIONS.map((s) => <option key={s} value={s}>{s} 秒</option>)}
              </select>
              <div className="hint">同一批內公平隨機，早一批一定優先。訂單以「被包進的區塊時間」分批，建議至少是區塊時間的 2～3 倍（ME 測試網約 5 秒一塊 → 10～15 秒），否則批次尾端按下的人容易落到下一批。熱門場次建議 30～60 秒：批次越長，越不怕開賣瞬間的網路延遲與塞車。</div>
            </div>
            <div className="field"><label>活動開始</label><input type="datetime-local" value={f.batchStartTime} onChange={set("batchStartTime")} /></div>
          </div>
            </>
          ) : (
            <>
          <div className="grid2">
            <div className="field"><label>登記開始</label><input type="datetime-local" value={f.regStart} onChange={set("regStart")} />
              <div className="hint">預設為建立後立即開放。</div></div>
            <div className="field"><label>登記截止</label><input type="datetime-local" value={f.regEnd} onChange={set("regEnd")} /></div>
            <div className="field"><label>開獎期限</label><input type="datetime-local" value={f.revealDeadline} onChange={set("revealDeadline")} />
              <div className="hint">截止後須在期限內上傳種子開獎，逾期活動自動取消、全額退款。</div></div>
            <div className="field"><label>活動開始</label><input type="datetime-local" value={f.startTime} onChange={set("startTime")} /></div>
          </div>
            </>
          )}
        </div>

      <div className="card" id="s-rules">
        <h2>購買與轉讓規則（寫入合約）</h2>
        <div className="grid2">
          <div className="field"><label>每人限購（張）</label><input type="number" min="1" max="10" value={f.maxPerPerson} onChange={set("maxPerPerson")} />
            <div className="hint">以 ME ID 計算，換錢包也一樣。</div></div>
          <div className="field"><label>每人可指定轉讓（次）</label>
            <select value={f.transferLimit} onChange={set("transferLimit")}>
              {[0, 1, 2, 3, 5].map((n) => <option key={n} value={n}>{n === 0 ? "不開放轉讓" : `${n} 次`}</option>)}
            </select>
            <div className="hint">{Number(f.transferLimit) > 1 ? "次數越多，越容易被黃牛私下加價轉賣。"
              : Number(f.transferLimit) === 0 ? (Number(f.maxPerPerson) > 1
                ? "不能指定轉給別人，但買多張的人仍可分票（張數 − 1 次）。要完全擋住私下轉賣，每人限購請設 1 張。"
                : "熱門場次建議這樣設：票只能釋出回候補池，由系統以原價配給下一位。賣家不能選買家，私下交易就無法交貨。")
              : "買多張的人另外可分票給朋友（張數 − 1 次）。"}</div></div>
          <div className="field"><label>轉讓抽成（%，上限 10）</label><input type="number" min="0" max="10" step="0.5" value={f.royalty} onChange={set("royalty")} /></div>
        </div>
        <label className="check">
          <input type="checkbox" checked={f.onePerHolder} onChange={set("onePerHolder")} />
          <span>一人一張入場：同一位持票人只能用一張票入場，多買的票必須在活動前分給朋友（防止多買的入場碼被轉賣）</span>
        </label>
        <p className="hint">{isBatch ? "開賣後" : "登記開始後"}，票價、張數與規則都不能再修改。</p>
      </div>

      {!isBatch && (
        <div className="card" id="s-seed">
          <h2>抽選種子</h2>
          <p className="small">瀏覽器已產生一組隨機種子，建立活動時只會把它的承諾值寫上鏈。截止後由你上傳種子開獎，任何人都能驗證你沒有事後更換。</p>
          <p className="small muted">承諾值：<code>{commit}</code></p>
          <button type="button" className="btn ghost block" onClick={download}>{downloaded ? "再次下載種子檔" : "① 下載種子檔"}</button>
          <label className="check" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={saved} disabled={!downloaded} onChange={(e) => setSaved(e.target.checked)} />
            <span>② 我已妥善保存種子檔。遺失將無法開獎，活動會被取消並全額退款。</span>
          </label>
        </div>
      )}
      <button className="btn block" disabled={(!isBatch && (!downloaded || !saved)) || busy}>{isBatch ? "建立活動" : "③ 建立活動"}</button>
    </form>
    <CreatePreview f={f} zones={zones} tiers={tiers} poster={media.poster} seatmap={media.seatmap} isBatch={isBatch} />
    </div>
  );
}

/** 即時預覽：主辦方一邊填，右邊就是粉絲會看到的票券 */
function CreatePreview({ f, zones, tiers, poster, seatmap, isBatch }) {
  const posterUrl = usePreview(poster);
  const mapUrl = usePreview(seatmap);
  const mapZones = zones.map((z, i) => {
    let price = 0n;
    try { price = parseEther(z.price || "0"); } catch { /* 還沒填好的票價先當 0 */ }
    return { index: i, name: z.name.trim() || `票區 ${i + 1}`, color: z.color, price, accessible: !!z.accessible };
  });
  const start = fromInput(isBatch ? f.batchStartTime : f.startTime);
  const date = Number.isFinite(start) ? new Date(start * 1000) : null;
  return (
    <aside className="create-preview" aria-label="粉絲看到的票券預覽">
      <p className="create-preview-k">粉絲會看到的票券</p>
      <div className="event-row">
        <div className="er-art">
          {posterUrl && <img className="er-bg" src={posterUrl} alt="" />}
          <div className="er-thumb">{posterUrl ? <img src={posterUrl} alt="活動海報預覽" /> : <Mascot className="er-mascot" />}</div>
          <div className="er-main">
            <p className="er-kind">{isBatch ? "分批搶購" : "抽選"}・{f.venue.trim() || "地點"}</p>
            <h3>{f.title.trim() || "活動名稱"}</h3>
          </div>
        </div>
        <div className="er-stub">
          <p className="er-date">
            <span className="er-d">{date ? `${date.getMonth() + 1}/${date.getDate()}` : "日期待填"}</span>
            {date && <span className="er-w">{date.toLocaleString("zh-TW", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}</span>}
          </p>
          <p className="er-status soon">● 尚未開賣</p>
          <p className="er-price"><b>{priceRange({ zones: mapZones })}</b> <span>{zones.length} 個票區</span></p>
        </div>
      </div>
      <dl className="create-preview-facts">
        <div><dt>售票方式</dt><dd>{isBatch ? `分批搶購，每 ${f.batchSecs || "?"} 秒一批` : "實名登記抽選"}</dd></div>
        <div><dt>價位</dt><dd>{tiers.map((x) => x.name || "未命名").join("、")}</dd></div>
        <div><dt>每人限購</dt><dd>{f.maxPerPerson} 張</dd></div>
      </dl>
      {(mapUrl || zones.length > 1) && (
        <>
          <p className="create-preview-k">粉絲會看到的座位圖</p>
          <SeatMap image={mapUrl} zones={mapZones} />
        </>
      )}
    </aside>
  );
}
