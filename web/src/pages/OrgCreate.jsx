// O2 建立活動（EV-1、EV-2）：主辦方選擇售票方式
//   抽選：在瀏覽器產生隨機種子，強制下載種子檔並確認已保存，才送出承諾
//   分批搶購：設定票區（名稱、價格、張數）、批次長度、開賣與停售時間；不需要種子
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, Trash2 } from "lucide-react";
import { hexlify, keccak256, parseEther, ZeroHash } from "ethers";
import { useApp } from "../lib/app";
import { putEventMeta } from "../lib/api";
import { NeedAccount } from "../components/ui";
import { ImagePicker, SectionsEditor, badImageUrl, resolveMedia } from "../components/MediaFields";
import Ticket from "../components/Ticket";
import { imageUrl } from "../lib/api";

const toInput = (unix) => {
  const d = new Date(unix * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromInput = (s) => Math.floor(new Date(s).getTime() / 1000);

const ZONE_COLORS = ["#ff5a1f", "#ffb347", "#f5c400", "#0f8a5f", "#c2410c", "#8c6a55"];
const BATCH_OPTIONS = [5, 10, 15, 30, 60];
const TIME_KEYS = ["regStart", "regEnd", "revealDeadline", "startTime", "saleStart", "saleEnd", "batchStartTime"];

/** 票區的鏈下顯示資訊（名稱、顏色、視線受限揭露） */
export function zoneMeta(z) {
  const out = { name: z.name.trim(), color: z.color };
  if (z.obstructed) Object.assign(out, { obstructed: true, note: (z.note || "").trim() });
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
      <NeedAccount text="請先在右上角選擇主辦方帳號">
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
    regStart: toInput(t), regEnd: toInput(t + 86400), // 抽選：建立後立即開放登記 revealDeadline: toInput(t + 86400 + 3600), startTime: toInput(t + 8 * 86400),
    saleStart: toInput(t + 600), saleEnd: toInput(t + 3 * 86400), batchStartTime: toInput(t + 8 * 86400),
  });
  const [mode, setMode] = useState("lottery");
  // 海報、座位圖、分段介紹：活動上鏈後才上傳（上傳要驗證主辦方就是這場活動的建立者）
  const [media, setMedia] = useState({ poster: "", seatmap: "", sections: [{ title: "演出陣容", text: "", images: [] }, { title: "交通資訊", text: "", images: [] }] });
  const setMediaVal = (k) => (v) => setMedia((m) => ({ ...m, [k]: v }));
  const [f, setF] = useState({
    title: "", description: "", venue: "", organizer_name: "", notice: "",
    price: "0.005", supply: "100", maxPerPerson: "1", royalty: "5", transferLimit: "1", onePerHolder: true, batchSecs: "10",
    ...timeDefaults(now),
  });
  const [zones, setZones] = useState([
    { name: "搖滾區", price: "0.005", supply: "50", color: ZONE_COLORS[0] },
    { name: "一般區", price: "0.003", supply: "200", color: ZONE_COLORS[1] },
  ]);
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
  const setZoneVal = (i, k, v) => setZones((zs) => zs.map((z, j) => (j === i ? { ...z, [k]: v } : z)));
  const setZone = (i, k) => (e) => setZoneVal(i, k, e.target.value);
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
    if (!(p.maxPerPerson >= 1 && p.maxPerPerson <= 10)) return notify("error", "每人限購請填 1–10 張");
    // 合約只回「資料有誤」，這裡先把合約會擋的情況講清楚
    const chainT = chainNow();
    if (p.regEnd <= chainT) {
      return notify("error", `${isBatch ? "停售" : "登記截止"}時間已經過了：鏈上目前時間是 ${toInput(chainT).replace("T", " ")}${isLocal ? "（本機鏈被快轉過）" : ""}。請按「重設為建議時間」。`, 9000);
    }
    if (!(p.royaltyBps >= 0 && p.royaltyBps <= 1000)) return notify("error", "轉讓抽成請填 0–10%");
    if (isBatch && !(p.batchSecs >= 1 && p.batchSecs <= 3600)) return notify("error", "每批間隔請填 1–3600 秒");
    if (chainZones.some((z) => !(z.supply > 0))) return notify("error", "每個票區的張數都要大於 0");
    if (zones.some((z) => !z.name.trim())) return notify("error", "請填寫每個票區的名稱");
    if (zones.some((z) => z.obstructed && !(z.note || "").trim())) return notify("error", "視線受限的票區請說明哪裡被擋");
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
        title: f.title, description: f.description, venue: f.venue, organizer_name: f.organizer_name, notice: f.notice, ...uploaded,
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
        <div className="field"><label>活動名稱</label><input value={f.title} onChange={set("title")} maxLength={80} required /></div>
        <div className="field"><label>介紹</label><textarea value={f.description} onChange={set("description")} maxLength={2000} /></div>
        <div className="grid2">
          <div className="field"><label>地點</label><input value={f.venue} onChange={set("venue")} maxLength={120} /></div>
          <div className="field"><label>主辦單位</label><input value={f.organizer_name} onChange={set("organizer_name")} maxLength={60} /></div>
        </div>
        <div className="grid2">
          <ImagePicker label="海報（選填）" value={media.poster} onChange={setMediaVal("poster")} notify={notify} hint="首頁卡片、票券主圖、活動頁橫幅都會用這張。建議橫式 16:9。" />
          <ImagePicker label="座位圖（選填）" value={media.seatmap} onChange={setMediaVal("seatmap")} notify={notify} hint="場地的實際座位配置。沒有的話，活動頁會依票價自動畫示意圖。" />
        </div>
        <SectionsEditor value={media.sections} onChange={setMediaVal("sections")} notify={notify} />
        <div className="field"><label>購票須知（選填）</label><textarea value={f.notice} onChange={set("notice")} maxLength={2000} placeholder="例如：入場需出示學生證；未滿 12 歲需家長陪同。" /></div>
        <p className="hint">圖片會在活動建立後上傳，每張需要一次錢包簽章。</p>
      </div>

      <div className="card" id="s-zones">
        <h2>票區與價格（寫入合約）</h2>
          <div className="zone-editor">
            {zones.map((z, i) => (
              <div className="zone-edit" key={i}>
                <div className="zone-edit-row">
                  <input type="color" aria-label="票區顏色" value={z.color} onChange={setZone(i, "color")} />
                  <input aria-label="票區名稱" value={z.name} onChange={setZone(i, "name")} maxLength={20} placeholder="票區名稱" />
                  <input aria-label="票價（MEC）" inputMode="decimal" value={z.price} onChange={setZone(i, "price")} placeholder="票價" />
                  <input aria-label="張數" type="number" min="1" value={z.supply} onChange={setZone(i, "supply")} placeholder="張數" />
                  <button type="button" className="btn small ghost" aria-label="刪除票區" disabled={zones.length <= 1} onClick={() => setZones((zs) => zs.filter((_, j) => j !== i))}><Trash2 size={16} /></button>
                </div>
                <label className="check zone-obs">
                  <input type="checkbox" checked={!!z.obstructed} onChange={(e) => setZoneVal(i, "obstructed", e.target.checked)} />
                  <span>視線部分受限</span>
                </label>
                {z.obstructed && (
                  <input className="zone-obs-note" aria-label={`票區 ${i + 1} 視線受限說明`} value={z.note || ""} onChange={(e) => setZoneVal(i, "note", e.target.value)} maxLength={80} placeholder="說明哪裡被擋，例如：後排被音控台遮擋，看不到舞台右側" />
                )}
                {isBatch && (
                  <label className="check zone-obs">
                    <input type="checkbox" checked={!!z.accessible} onChange={(e) => setZoneVal(i, "accessible", e.target.checked)} />
                    <span>無障礙席（需無障礙資格，每人本人＋1 位陪同，不能轉讓）</span>
                  </label>
                )}
              </div>
            ))}
            <div className="zone-edit-head small muted"><span /><span>名稱</span><span>票價（MEC）</span><span>張數</span><span /></div>
          </div>
          {zones.length < 16 && (
            <button type="button" className="btn small ghost" onClick={() => setZones((zs) => [...zs, { name: "", price: "0.005", supply: "100", color: ZONE_COLORS[zs.length % ZONE_COLORS.length] }])}>
              <Plus size={16} /> 新增票區
            </button>
          )}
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
              <div className="hint">同一批內公平隨機，早一批一定優先。訂單以「被包進的區塊時間」分批，建議至少是區塊時間的 2～3 倍（ME 測試網約 5 秒一塊 → 10～15 秒），否則批次尾端按下的人容易落到下一批。</div>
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
            <div className="hint">{Number(f.transferLimit) > 1 ? "次數越多，越容易被黃牛私下加價轉賣。" : "買多張的人另外可分票給朋友（張數 − 1 次）。"}</div></div>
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
    <CreatePreview f={f} zones={zones} poster={media.poster} isBatch={isBatch} />
    </div>
  );
}

/** 即時預覽：主辦方一邊填，右邊就是粉絲會看到的票券 */
function CreatePreview({ f, zones, poster, isBatch }) {
  const posterUrl = useMemo(() => (poster instanceof File ? URL.createObjectURL(poster) : imageUrl(poster)), [poster]);
  useEffect(() => () => { if (poster instanceof File) URL.revokeObjectURL(posterUrl); }, [poster, posterUrl]);
  const start = fromInput(isBatch ? f.batchStartTime : f.startTime);
  const z = zones[0] || {};
  return (
    <aside className="create-preview" aria-label="粉絲看到的票券預覽">
      <p className="create-preview-k">粉絲會看到的票券</p>
      <Ticket title={f.title.trim() || "活動名稱"} start={Number.isFinite(start) ? start : undefined} venue={f.venue.trim() || "地點"}
        zone={z.name || "票區"} color={z.color} seat={isBatch ? "電腦配位" : "抽選"} holder="粉絲的名字" poster={posterUrl} compact
        ribbon={zones.length > 1 ? "VIP" : null} />
      <dl className="create-preview-facts">
        <div><dt>售票方式</dt><dd>{isBatch ? `分批搶購，每 ${f.batchSecs || "?"} 秒一批` : "實名登記抽選"}</dd></div>
        <div><dt>票區</dt><dd>{zones.map((x) => x.name || "未命名").join("、")}</dd></div>
        <div><dt>每人限購</dt><dd>{f.maxPerPerson} 張</dd></div>
      </dl>
    </aside>
  );
}
