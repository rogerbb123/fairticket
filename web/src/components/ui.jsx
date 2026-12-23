import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Check, CircleAlert } from "lucide-react";
import { addBurner, loadBurners, rateLimitedAt, useApp } from "../lib/app";
import { HAS_MODES, STATUS_LABEL, setSiteMode, siteMode } from "../lib/config";
import { saleState, short } from "../lib/chain";
import { explainError, plainMessage } from "../lib/errors";
import Mascot from "./Mascot";

/** 狀態標籤：傳入 ev 時依售票方式顯示（搶購：即將開賣／販售中／已售完…） */
export function StatusBadge({ status, ev }) {
  const { chainNow } = useApp();
  const sale = ev ? saleState(ev, chainNow()) : null;
  if (sale) return <span className={`badge ${sale.tone}`}>{sale.label}</span>;
  let st = status ?? ev?.status;
  // 登記截止後主辦方還沒結束登記，合約仍是 Registering：照時間顯示「等待開獎」，與活動頁內文一致
  if (st === "Registering" && ev && ev.regEnd <= chainNow()) st = "Closed";
  const tone = { Registering: "brand", Drawn: "ok", Cancelled: "bad", Closed: "warn", Drawing: "warn" }[st] || "";
  return <span className={`badge ${tone}`}>{STATUS_LABEL[st] || st}</span>;
}

/** 售票方式標籤 */
export function ModeBadge({ ev }) {
  return ev.mode === "batch" ? <span className="mode-tag batch">分批搶購</span> : <span className="mode-tag lottery">抽選</span>;
}

export function Loading({ text = "載入中…", shape, count = 3 }) {
  // 被限流時 ethers 會自動重試，可能要等幾十秒：說明原因，免得使用者以為當掉
  const [busy, setBusy] = useState(() => Date.now() - rateLimitedAt < 60_000);
  useEffect(() => {
    const on = () => setBusy(true);
    window.addEventListener("ft-rate-limited", on);
    return () => window.removeEventListener("ft-rate-limited", on);
  }, []);
  if (busy) return (
    <div className="sk-busy" role="status" aria-live="polite" aria-busy="true">
      <Mascot mood="idle" className="sk-mascot" />
      <p>目前連線請求較多，正在自動重試，請稍候…</p>
    </div>
  );
  if (!shape) return (
    <div className="sk-busy sk-plain" role="status" aria-busy="true">
      <Mascot mood="idle" className="sk-mascot" />
      <p>{text}</p>
    </div>
  );

  const lines = <div className="sk-lines"><span className="sk-line sk-short" /><span className="sk-line sk-title" /><span className="sk-line" /></div>;
  return (
    <div className={`sk-loading sk-${shape}`} role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">{text}</span>
      <div className="sk-content" aria-hidden="true">
        {shape === "rows" && Array.from({ length: count }, (_, i) => (
          <div className="sk-row" key={i}>
            <div className="sk-art sk-sweep"><div className="sk-thumb" />{lines}</div>
            <div className="sk-row-stub"><div className="sk-stub-content sk-sweep"><span className="sk-line sk-date" /><span className="sk-line sk-status" /><span className="sk-line sk-price" /><span className="sk-line sk-button" /></div></div>
          </div>
        ))}
        {shape === "event" && <>
          <div className="sk-banner sk-sweep">{lines}</div>
          <div className="sk-event-cols">
            <div className="sk-description sk-sweep">{lines}{lines}</div>
            <div className="sk-preview"><div className="sk-preview-poster sk-sweep">{lines}</div><div className="sk-pass-stub"><div className="sk-fields sk-sweep">{lines}{lines}{lines}</div></div></div>
          </div>
        </>}
        {shape === "wallet" && <>
          {/* 錢包：沿用真實版面的 class（票面、收票地址一排、紀錄整排），尺寸自然一致 */}
          <div className="wallet-ticket">
            <div className="wallet-main sk-wallet-main sk-sweep"><span className="sk-line sk-w-k" /><span className="sk-line sk-w-v" /></div>
            <div className="wallet-stub sk-wallet-stub">
              {[0, 1, 2].map((i) => <div key={i} className="sk-lines sk-w-pair"><span className="sk-line sk-w-dt" /><span className="sk-line sk-w-dd" /></div>)}
            </div>
          </div>
          <div className="card wallet-card wallet-recv sk-sweep">
            <div className="sk-w-qr" />
            <div className="sk-lines"><span className="sk-line sk-w-h" /><span className="sk-line sk-short" /><span className="sk-line" /></div>
            <span className="sk-line sk-w-copy" />
          </div>
          <div className="card wallet-card wallet-history sk-sweep">
            <span className="sk-line sk-w-h" />
            {[0, 1, 2, 3].map((i) => <div key={i} className="sk-w-row"><span className="sk-line sk-w-tag" /><div className="sk-lines"><span className="sk-line" /><span className="sk-line sk-short" /></div><span className="sk-line sk-w-amt" /></div>)}
          </div>
        </>}
        {shape === "check" && (
          /* 票券查詢：沿用查詢結果的票面 class（電腦版橫票、手機直票），載完位置不跳 */
          <div className="epass check-ticket">
            <div className="pass-poster sk-sweep"><div className="pass-title sk-lines"><span className="sk-line sk-title" /><span className="sk-line sk-short" /></div></div>
            <div className="pass-stub check-stub sk-check-stub">
              <div className="sk-check-rows">
                <span className="sk-line sk-status" />
                {[0, 1, 2, 3].map((i) => <div key={i} className="sk-check-row"><span className="sk-line" /><span className="sk-line" /></div>)}
              </div>
            </div>
          </div>
        )}
        {shape === "ticket" && <>
          <div className="sk-pass-top"><span className="sk-line sk-short" /></div>
          <div className="sk-pass-poster sk-sweep">{lines}</div>
          <div className="sk-pass-stub">
            <div className="sk-pass-content sk-sweep">
              <div className="sk-qr" />
              <div className="sk-timer"><span className="sk-line" /></div>
              <div className="sk-fields">{lines}{lines}{lines}</div>
            </div>
          </div>
        </>}
      </div>
    </div>
  );
}

/** 複製按鈕：按下後 2 秒內變成「✓ 已複製」（只有線條的打勾，沒有底色），讀螢幕軟體也會念出來；瀏覽器不允許時跳錯誤提示 */
export function CopyButton({ text, label, className = "btn small ghost", style }) {
  const { notify } = useApp();
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      notify("error", "瀏覽器不允許複製，請手動選取文字");
    }
  }
  return (
    <button type="button" className={`${className} copy-btn${copied ? " is-copied" : ""}`} style={style} onClick={copy}>
      {copied ? <><Check size={16} strokeWidth={3} aria-hidden />已複製</> : label}
      <span className="sr-only" aria-live="polite">{copied ? `${label}：已複製` : ""}</span>
    </button>
  );
}

/** 同步鎖住連點，等待完整非同步操作後才恢復。 */
export function TxButton({ onClick, pending = "處理中…", disabled, children, ...props }) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const { notify } = useApp();
  async function run(e) {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    try { await onClick?.(e); }
    catch (err) { notify("error", explainError(err)); }
    finally { lock.current = false; setBusy(false); }
  }
  return <button type="button" {...props} disabled={disabled || busy} aria-busy={busy} onClick={run}>{busy ? pending : children}</button>;
}

export function ErrorBox({ error }) {
  const { refresh } = useApp();
  if (!error) return null;
  return <div className="notice bad">{plainMessage(error) || (Date.now() - rateLimitedAt < 60_000 ? "目前連線請求較多，請等一下再按重試" : "讀取資料失敗，請確認網路後重新整理")} <button className="btn small" onClick={refresh}>重試</button></div>;
}

export function Toast() {
  const { toast } = useApp();
  if (!toast) return null;
  return (
    <div key={`${toast.kind}${toast.text}`} className={`toast ${toast.kind}`} role="status">
      {toast.kind === "pending" ? <span className="spinner" aria-hidden /> : toast.kind === "success" ? <Check size={18} strokeWidth={3} aria-hidden /> : toast.kind === "error" ? <CircleAlert size={18} aria-hidden /> : null}
      <span>
        {toast.text}
        {toast.link && <> · <a href={toast.link} target="_blank" rel="noreferrer">在區塊瀏覽器查看 ↗</a></>}
      </span>
    </div>
  );
}

/** 打開右上角的帳號選單（需要帳號的頁面與按鈕用）。等這次點擊結束才開，不然會被「點選單外面就關閉」關掉 */
export const openPicker = () => setTimeout(() => window.dispatchEvent(new Event("ft-open-picker")));

/** 空白狀態：吉祥物＋一句話＋下一步，頁面沒有內容可放時用 */
export function EmptyState({ title, text, children }) {
  return (
    <div className="empty">
      <Mascot follow className="empty-mascot" />
      <h2>{title}</h2>
      {text && <p className="muted">{text}</p>}
      {children && <div className="row empty-actions">{children}</div>}
    </div>
  );
}

export function NeedAccount({ children, text = "請先選擇帳號" }) {
  const { address, cfg, isLocal } = useApp();
  if (address) return children;
  const demoMode = !isLocal && cfg?.identityMode === "mock";
  return (
    <EmptyState title={text} text={demoMode ? "體驗模式不用裝錢包，用的是測試幣。" : null}>
      <button type="button" className="btn press" onClick={openPicker}>選擇帳號</button>
    </EmptyState>
  );
}

const GROUPS = { fan: "粉絲", organizer: "主辦方", gate: "驗票人員", attacker: "紅隊（同一個 ME ID 的 5 個錢包）", admin: "平台" };

/** 帳號顯示名稱：示範帳號、體驗帳號用名字，其他用縮短的地址 */
export function accountLabel(cfg, account, address) {
  if (account?.kind === "demo") return (cfg?.demoAccounts || []).find((d) => d.index === account.index)?.label || short(address);
  if (account?.kind === "burner") return loadBurners().find((b) => b.id === account.id)?.name || short(address);
  return short(address);
}

export function AccountPicker() {
  const { cfg, isLocal, address, account, chooseAccount, notify } = useApp();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const demo = cfg?.demoAccounts || [];
  const burners = loadBurners();
  const demoMode = !isLocal && cfg?.identityMode === "mock"; // 體驗模式：模擬身分
  const realMode = !!cfg && !isLocal && !demoMode; // 真實模式：只接受瀏覽器錢包（MetaMask 等）
  const hasWallet = typeof window !== "undefined" && !!window.ethereum;
  const label = accountLabel(cfg, account, address);
  const newBurner = (role) => {
    const b = addBurner(`${role} ${loadBurners().filter((x) => x.name.startsWith(role)).length + 1}`);
    chooseAccount({ kind: "burner", id: b.id, key: b.key });
    setOpen(false);
  };

  const modeName = HAS_MODES ? (siteMode() === "demo" ? "體驗模式・測試幣" : "真實模式・ME ID") : isLocal ? "本機 demo" : "";
  const pickerRef = useRef(null);
  const pickerButton = useRef(null);
  const close = () => { setOpen(false); pickerButton.current?.focus(); };
  useEffect(() => {
    const on = () => { setOpen(true); pickerButton.current?.focus(); };
    window.addEventListener("ft-open-picker", on);
    return () => window.removeEventListener("ft-open-picker", on);
  }, []);
  useEffect(() => {
    if (!open) return;
    const outside = (e) => { if (!pickerRef.current?.contains(e.target)) { setOpen(false); pickerButton.current?.focus(); } };
    const escape = (e) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); pickerButton.current?.focus(); } };
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("click", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  const item = (key, on, name, sub, onClick) => (
    <button key={key} type="button" className={`pm-item${on ? " on" : ""}`} aria-current={on || undefined} onClick={onClick}>
      <span className="pm-avatar" aria-hidden>{avatarOf(name)}</span>
      <span className="pm-item-text"><b>{name}</b><small>{sub}</small></span>
      {on && <span className="pm-check" aria-label="使用中">✓</span>}
    </button>
  );

  return (
    <div className="picker" ref={pickerRef} onBlur={(e) => { if (open && !e.currentTarget.contains(e.relatedTarget)) close(); }}>
      <button ref={pickerButton} className="btn small ghost picker-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {address && <span className="pm-avatar sm" aria-hidden>{avatarOf(label)}</span>}
        <span className="picker-btn-name">{address ? label || short(address) : "選擇帳號"}</span> ▾
      </button>
      {open && (
        <div className="picker-menu">
          {/* 目前帳號 */}
          <div className="pm-me">
            <span className="pm-avatar lg" aria-hidden>{address ? avatarOf(label) : "?"}</span>
            <div className="pm-me-text">
              <b>{address ? label : "還沒選帳號"}</b>
              <small>{address ? short(address) : "選一個帳號就能買票"}{modeName && `・${modeName}`}</small>
            </div>
          </div>

          {HAS_MODES && (
            <div className="pm-sec">
              <div className="segmented pm-mode" role="tablist" aria-label="模式">
                <button type="button" className={siteMode() === "demo" ? "on" : ""} onClick={() => siteMode() !== "demo" && setSiteMode("demo")}>體驗模式</button>
                <button type="button" className={siteMode() === "real" ? "on" : ""} onClick={() => siteMode() !== "real" && setSiteMode("real")}>真實 ME ID</button>
              </div>
              <p className="pm-hint">{siteMode() === "demo" ? "不用裝錢包就能玩，用的是測試幣" : "用 ME Pass 綁定的 MetaMask 錢包"}</p>
            </div>
          )}

          {isLocal && Object.entries(GROUPS).map(([role, title]) => {
            const items = demo.filter((d) => d.role === role);
            if (!items.length) return null;
            return (
              <div key={role} className="pm-sec">
                <div className="pm-title">{title}</div>
                {items.map((d) => item(d.index, account?.kind === "demo" && account.index === d.index, d.label, `示範帳號 #${d.index}`,
                  () => { chooseAccount({ kind: "demo", index: d.index }); close(); }))}
              </div>
            );
          })}

          {demoMode && (
            <div className="pm-sec">
              <div className="pm-title">體驗錢包 <small>存在這台裝置</small></div>
              {burners.map((b) => item(b.id, account?.kind === "burner" && account.id === b.id, b.name, short(b.id),
                () => { chooseAccount({ kind: "burner", id: b.id }); close(); }))}
              <div className="pm-new">
                <button type="button" className="pm-chip" onClick={() => newBurner("粉絲")}>＋ 粉絲錢包</button>
                <button type="button" className="pm-chip" onClick={() => newBurner("主辦方")}>＋ 主辦方錢包</button>
              </div>
            </div>
          )}

          {hasWallet && (
            <div className="pm-sec">
              <button type="button" className="btn block pm-wallet" onClick={async () => {
                try {
                  // 每次都讓錢包跳出帳戶選擇（eth_requestAccounts 只會沿用已授權的帳戶，換了帳戶也選不到）
                  try {
                    await window.ethereum.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
                  } catch (e) {
                    if (e?.code === 4001) throw e; // 使用者在錢包按取消
                    await window.ethereum.request({ method: "eth_requestAccounts" }); // 不支援選帳戶的錢包
                  }
                  chooseAccount({ kind: "injected" });
                  close();
                } catch (e) { notify("error", explainError(e)); }
              }}>
                連接 MetaMask
              </button>
            </div>
          )}
          {realMode && !hasWallet && (
            <div className="pm-sec">
              <div className="pm-title">真實模式需要瀏覽器錢包</div>
              <ol className="pm-steps">
                <li>安裝 <a href="https://metamask.io/download/" target="_blank" rel="noreferrer">MetaMask</a></li>
                <li>在 ME Pass App 把 MetaMask 的錢包地址綁成子帳戶</li>
                <li>重新整理這一頁，選「連接 MetaMask」</li>
              </ol>
              <p className="pm-hint">網站不會要你貼上私鑰；簽名都在錢包裡確認。</p>
            </div>
          )}

          {/* 匯入私鑰只留給體驗模式（測試幣）：真實模式的錢包綁著 ME ID，私鑰不該貼進網頁 */}
          {demoMode && (
            <details className="pm-sec pm-adv">
              <summary>進階：匯入測試子帳戶私鑰</summary>
              <p className="pm-hint">僅供測試，關閉分頁即清除。</p>
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="0x…" aria-label="測試子帳戶私鑰" />
              <button className="btn small block" style={{ marginTop: 8 }} onClick={() => { chooseAccount({ kind: "key", key: key.trim() }); setKey(""); close(); }}>
                使用此帳戶
              </button>
            </details>
          )}

          <div className="pm-foot">
            <div className="pm-title">工作人員</div>
            <div className="pm-staff">
              <Link className="pm-chip" to="/org" onClick={close}>主辦方後台</Link>
              <Link className="pm-chip" to="/gate" onClick={close}>驗票</Link>
              <Link className="pm-chip" to="/live" onClick={close}>幕後看板</Link>
            </div>
            {address && <button type="button" className="pm-logout" onClick={() => { chooseAccount(null); close(); }}>登出</button>}
          </div>
        </div>
      )}
    </div>
  );
}

/** 頭像字：名字的最後一個字（粉絲 小貝 → 貝）；只有地址時用「錢」 */
const avatarOf = (name) => (!name || /^0x/i.test(name) ? "錢" : [...name.trim()].pop());
