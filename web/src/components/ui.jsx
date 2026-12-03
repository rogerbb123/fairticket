import { useState } from "react";
import { Link } from "react-router-dom";
import { addBurner, loadBurners, useApp } from "../lib/app";
import { HAS_MODES, STATUS_LABEL, setSiteMode, siteMode } from "../lib/config";
import { saleState, short } from "../lib/chain";

/** 狀態標籤：傳入 ev 時依售票方式顯示（搶購：即將開賣／販售中／已售完…） */
export function StatusBadge({ status, ev }) {
  const { chainNow } = useApp();
  const sale = ev ? saleState(ev, chainNow()) : null;
  if (sale) return <span className={`badge ${sale.tone}`}>{sale.label}</span>;
  const st = status ?? ev?.status;
  const tone = { Registering: "brand", Drawn: "ok", Cancelled: "bad", Closed: "warn", Drawing: "warn" }[st] || "";
  return <span className={`badge ${tone}`}>{STATUS_LABEL[st] || st}</span>;
}

/** 售票方式標籤 */
export function ModeBadge({ ev }) {
  return ev.mode === "batch" ? <span className="mode-tag batch">分批搶購</span> : <span className="mode-tag lottery">抽選</span>;
}

export function Loading({ text = "載入中…" }) {
  return <p className="muted center" style={{ padding: "32px 0" }}>{text}</p>;
}

export function ErrorBox({ error }) {
  if (!error) return null;
  return <div className="notice bad">{error.message && /[一-鿿]/.test(error.message) ? error.message : "讀取資料失敗，請確認網路後重新整理"}</div>;
}

export function Toast() {
  const { toast } = useApp();
  if (!toast) return null;
  return (
    <div className={`toast ${toast.kind}`} role="status">
      {toast.text}
      {toast.link && <> · <a href={toast.link} target="_blank" rel="noreferrer">在區塊瀏覽器查看 ↗</a></>}
    </div>
  );
}

export function NeedAccount({ children, text = "請先在右上角選擇帳號" }) {
  const { address } = useApp();
  if (!address) return <div className="notice warn">{text}</div>;
  return children;
}

const GROUPS = { fan: "粉絲", organizer: "主辦方", gate: "驗票人員", attacker: "紅隊（同一個 ME ID 的 5 個錢包）", admin: "平台" };

/** 帳號顯示名稱：示範帳號、體驗帳號用名字，其他用縮短的地址 */
export function accountLabel(cfg, account, address) {
  if (account?.kind === "demo") return (cfg?.demoAccounts || []).find((d) => d.index === account.index)?.label || short(address);
  if (account?.kind === "burner") return loadBurners().find((b) => b.id === account.id)?.name || short(address);
  return short(address);
}

export function AccountPicker() {
  const { cfg, isLocal, address, account, chooseAccount } = useApp();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const demo = cfg?.demoAccounts || [];
  const burners = loadBurners();
  const demoMode = !isLocal && cfg?.identityMode === "mock"; // 體驗模式：模擬身分
  const realMode = !!cfg && !isLocal && !demoMode; // 真實模式：只接受瀏覽器錢包（MetaMask 等）
  const hasWallet = typeof window !== "undefined" && !!window.ethereum;
  const label = accountLabel(cfg, account, address);
  const newBurner = (name) => {
    const b = addBurner(name);
    chooseAccount({ kind: "burner", id: b.id, key: b.key });
    setOpen(false);
  };

  return (
    <div className="picker">
      <button className="btn small ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {address ? label || short(address) : "選擇帳號"} ▾
      </button>
      {open && (
        <div className="picker-menu" onMouseLeave={() => setOpen(false)}>
          {isLocal &&
            Object.entries(GROUPS).map(([role, title]) => {
              const items = demo.filter((d) => d.role === role);
              if (!items.length) return null;
              return (
                <div key={role}>
                  <div className="group">{title}</div>
                  {items.map((d) => (
                    <button key={d.index} className={account?.kind === "demo" && account.index === d.index ? "on" : ""}
                      onClick={() => { chooseAccount({ kind: "demo", index: d.index }); setOpen(false); }}>
                      <span>{d.label}</span>
                      <span className="muted small">#{d.index}</span>
                    </button>
                  ))}
                </div>
              );
            })}
          {HAS_MODES && (
            <div style={{ padding: 8 }}>
              <div className="group" style={{ padding: "0 0 4px" }}>模式</div>
              <div className="segmented" role="tablist" aria-label="模式">
                <button type="button" className={siteMode() === "demo" ? "on" : ""} onClick={() => siteMode() !== "demo" && setSiteMode("demo")}>體驗模式</button>
                <button type="button" className={siteMode() === "real" ? "on" : ""} onClick={() => siteMode() !== "real" && setSiteMode("real")}>真實 ME ID</button>
              </div>
              <p className="hint">{siteMode() === "demo" ? "不用裝錢包就能玩" : "需要 ME Pass 錢包"}</p>
            </div>
          )}
          {demoMode && (
            <>
              <div className="group">體驗錢包（存在這台裝置，只有測試幣）</div>
              {burners.map((b) => (
                <button key={b.id} className={account?.kind === "burner" && account.id === b.id ? "on" : ""}
                  onClick={() => { chooseAccount({ kind: "burner", id: b.id }); setOpen(false); }}>
                  <span>{b.name}</span>
                  <span className="muted small">{short(b.id)}</span>
                </button>
              ))}
              <button onClick={() => newBurner(`粉絲 ${burners.filter((b) => b.name.startsWith("粉絲")).length + 1}`)}>＋ 建立粉絲錢包</button>
              <button onClick={() => newBurner(`主辦方 ${burners.filter((b) => b.name.startsWith("主辦方")).length + 1}`)}>＋ 建立主辦方錢包</button>
            </>
          )}
          {typeof window !== "undefined" && window.ethereum && (
            <>
              <div className="group">瀏覽器錢包</div>
              <button onClick={async () => {
                // 每次都讓錢包跳出帳戶選擇（eth_requestAccounts 只會沿用已授權的帳戶，換了帳戶也選不到）
                try {
                  await window.ethereum.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
                } catch (e) {
                  if (e?.code === 4001) return; // 使用者在錢包按取消
                  await window.ethereum.request({ method: "eth_requestAccounts" }); // 不支援選帳戶的錢包
                }
                chooseAccount({ kind: "injected" });
                setOpen(false);
              }}>
                連接 MetaMask
              </button>
            </>
          )}
          {realMode && !hasWallet && (
            <div style={{ padding: 8 }}>
              <div className="group" style={{ padding: "0 0 4px" }}>真實模式需要瀏覽器錢包</div>
              <ol className="hint" style={{ margin: 0, paddingLeft: 18 }}>
                <li>安裝 <a href="https://metamask.io/download/" target="_blank" rel="noreferrer">MetaMask</a></li>
                <li>在 ME Pass App 把 MetaMask 的錢包地址綁成子帳戶</li>
                <li>重新整理這一頁，選「連接 MetaMask」</li>
              </ol>
              <p className="hint">網站不會要你貼上私鑰；簽名都在錢包裡確認。</p>
            </div>
          )}
          {/* 匯入私鑰只留給體驗模式（測試幣）：真實模式的錢包綁著 ME ID，私鑰不該貼進網頁 */}
          {demoMode && (
            <div style={{ padding: 8 }}>
              <div className="group" style={{ padding: "0 0 4px" }}>匯入測試子帳戶私鑰</div>
              <p className="hint">僅供測試，關閉分頁即清除。</p>
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="0x…" />
              <button className="btn small block" style={{ marginTop: 6 }} onClick={() => { chooseAccount({ kind: "key", key: key.trim() }); setKey(""); setOpen(false); }}>
                使用此帳戶
              </button>
            </div>
          )}
          <div className="group">工作人員</div>
          <Link className="picker-link" to="/org" onClick={() => setOpen(false)}>主辦方後台</Link>
          <Link className="picker-link" to="/gate" onClick={() => setOpen(false)}>驗票</Link>
          <Link className="picker-link" to="/live" onClick={() => setOpen(false)}>幕後看板</Link>
          {address && (
            <button onClick={() => { chooseAccount(null); setOpen(false); }}>
              <span className="muted">登出</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
