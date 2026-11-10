import { useState } from "react";
import { useApp } from "../lib/app";
import { STATUS_LABEL } from "../lib/config";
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
  return <div className={`toast ${toast.kind}`} role="status">{toast.text}</div>;
}

export function NeedAccount({ children, text = "請先在右上角選擇帳號" }) {
  const { address } = useApp();
  if (!address) return <div className="notice warn">{text}</div>;
  return children;
}

const GROUPS = { fan: "粉絲", organizer: "主辦方", gate: "驗票人員", attacker: "紅隊（同一個 ME ID 的 5 個錢包）", admin: "平台" };

export function AccountPicker() {
  const { cfg, isLocal, address, account, chooseAccount } = useApp();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const demo = cfg?.demoAccounts || [];
  const label = account?.kind === "demo" ? demo.find((d) => d.index === account.index)?.label : short(address);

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
          {typeof window !== "undefined" && window.ethereum && (
            <>
              <div className="group">瀏覽器錢包</div>
              <button onClick={async () => { await window.ethereum.request({ method: "eth_requestAccounts" }); chooseAccount({ kind: "injected" }); setOpen(false); }}>
                連接 MetaMask
              </button>
            </>
          )}
          {!isLocal && (
            <div style={{ padding: 8 }}>
              <div className="group" style={{ padding: "0 0 4px" }}>匯入測試子帳戶私鑰</div>
              <p className="hint">僅供測試網 demo；正式版會改用 ME Pass 簽章，網頁不會接觸私鑰。私鑰只存在這個分頁，關閉即清除。</p>
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="0x…" />
              <button className="btn small block" style={{ marginTop: 6 }} onClick={() => { chooseAccount({ kind: "key", key: key.trim() }); setKey(""); setOpen(false); }}>
                使用此帳戶
              </button>
            </div>
          )}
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
