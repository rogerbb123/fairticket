// F5 入場碼：每 30 秒簽出新的 QR code（CK-1）
// 示範帳號／匯入私鑰：錢包直接簽（FT1）。MetaMask：錢包簽一次授權給手機上的臨時入場金鑰，之後由金鑰簽（FT2）。
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta } from "../lib/api";
import { loadEvent, seatLabel } from "../lib/chain";
import { Wallet } from "ethers";
import { CHECKIN_WINDOW, MAX_ENTRY_KEY_TTL, signEntryCode, signEntryCodeWithKey, signEntryKeyAuth, windowOf } from "../lib/signing";
import { ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function EntryCode() {
  return (
    <div className="page narrow">
      <NeedAccount>
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { tokenId } = useParams();
  const { contract, cfg, signer, address, account } = useApp();
  const now = useNow();
  const [code, setCode] = useState(null);
  const [bright, setBright] = useState(false);
  const signedWindow = useRef(null);

  const { data, error, loading } = useLoad(async () => {
    const t = await contract.tickets(tokenId);
    const owner = await contract.ownerOf(tokenId).catch(() => null);
    const [meta, ev] = await Promise.all([getEventMeta(Number(t.eventId)), loadEvent(contract, Number(t.eventId))]);
    const seat = seatLabel(meta, ev, { zone: Number(t.zone), seat: Number(t.seat) });
    const obstructed = meta?.zones?.[Number(t.zone)]?.obstructed;
    return { eventId: Number(t.eventId), used: t.used, owner, title: meta?.title, seat, onePerHolder: ev?.onePerHolder, obstructed };
  }, [tokenId]);

  const window_ = windowOf(now);
  const isOwner = data?.owner && address && data.owner.toLowerCase() === address.toLowerCase();

  // 外部錢包（MetaMask）每次簽章都會跳視窗，改用「手機入場金鑰」：錢包只簽一次授權
  const useKey = account?.kind === "injected";
  const [keyState, setKeyState] = useState(null); // { wallet, validUntil, auth } | { error }

  useEffect(() => {
    if (!useKey || !isOwner || !signer || data?.used) return;
    const k = loadEntryKey(cfg, tokenId, address, now);
    if (k) setKeyState(k);
    // 不自動跳出簽章視窗，等使用者按「授權這支手機」
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useKey, isOwner, signer, data?.used, tokenId, address, cfg]);

  async function authorizeDevice() {
    try {
      const wallet = Wallet.createRandom();
      const validUntil = now + MAX_ENTRY_KEY_TTL - 120; // 留 2 分鐘餘裕給鏈上時間差
      const auth = await signEntryKeyAuth(signer, { tokenId: BigInt(tokenId), entryKey: wallet.address, validUntil, chainId: cfg.chainId, contract: cfg.contract });
      saveEntryKey(cfg, tokenId, address, { pk: wallet.privateKey, validUntil, auth });
      signedWindow.current = null;
      setKeyState({ wallet, validUntil, auth });
    } catch {
      setKeyState({ error: "已取消授權" });
    }
  }

  useEffect(() => {
    if (!isOwner || !signer || data?.used || signedWindow.current === window_) return;
    const base = { tokenId: BigInt(tokenId), window: window_, chainId: cfg.chainId, contract: cfg.contract };
    if (useKey) {
      if (!keyState?.wallet) return;
      if (now >= keyState.validUntil) return setKeyState(null);
      signedWindow.current = window_;
      signEntryCodeWithKey(keyState.wallet, { ...base, validUntil: keyState.validUntil, auth: keyState.auth }).then(setCode).catch(() => setCode(null));
      return;
    }
    signedWindow.current = window_;
    signEntryCode(signer, base).then(setCode).catch(() => setCode(null));
  }, [window_, isOwner, signer, tokenId, cfg, data?.used, useKey, keyState, now]);

  // 入場時保持螢幕常亮
  useEffect(() => {
    let lock;
    if (bright && navigator.wakeLock) navigator.wakeLock.request("screen").then((l) => (lock = l)).catch(() => {});
    return () => lock?.release?.();
  }, [bright]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!isOwner) return <div className="notice bad">這張票不在你的錢包裡。<Link to="/me">回到我的票券</Link></div>;
  if (data.used) return <div className="notice ok">這張票已經入場使用過了。</div>;

  if (useKey && !keyState?.wallet) {
    return (
      <div className="card">
        <h2>{data.title || `活動 #${data.eventId}`}</h2>
        <p>請在<strong>到了驗票口、準備入場時</strong>再授權。入場碼每 30 秒更新一次；授權後由這支手機代你產生，錢包不會每 30 秒跳出簽章視窗。</p>
        <ul className="small muted">
          <li>只需要用錢包簽一次，不會花費任何款項</li>
          <li>授權只對票券 #{tokenId} 有效，約 13 分鐘後失效（防止把入場資格事先轉給別人）；票轉手後也會失效</li>
          <li>授權存在這個瀏覽器分頁，關掉分頁就要重新授權</li>
        </ul>
        {keyState?.error && <div className="notice warn" style={{ marginBottom: 10 }}>{keyState.error}</div>}
        <button className="btn block" onClick={authorizeDevice}>授權這支手機產生入場碼</button>
      </div>
    );
  }

  const left = CHECKIN_WINDOW - (now % CHECKIN_WINDOW);
  const r = 26;
  const c = 2 * Math.PI * r;
  return (
    <div className={`pass ${bright ? "bright" : ""}`}>
      <div className="pass-head">
      <h2>{data.title || `活動 #${data.eventId}`}</h2>
      <div className="seat-big" style={bright ? { color: "#111" } : undefined}>{data.seat}{data.obstructed && <span className="badge warn" style={{ marginLeft: 8, verticalAlign: "middle" }}>視線部分受限</span>}</div>
      <p className="pass-meta" style={bright ? { color: "#333" } : undefined}><span>票券 #{tokenId}</span><span>出示給驗票人員掃描</span>{data.onePerHolder && <span>本場一人限入場一張</span>}</p>
      </div>
      <div className="pass-body">
      <div className="qr-wrap">
        {code ? <QRCodeSVG value={code} size={260} level="M" marginSize={2} /> : <div style={{ width: 260, height: 260, display: "grid", placeItems: "center" }}>產生中…</div>}
      </div>
      <div className="row" style={{ justifyContent: "center", marginTop: 12 }}>
        <svg className="ring" viewBox="0 0 64 64" aria-label={`${left} 秒後更新`}>
          <circle cx="32" cy="32" r={r} fill="none" stroke="var(--line)" strokeWidth="6" />
          <circle cx="32" cy="32" r={r} fill="none" stroke="var(--brand)" strokeWidth="6" strokeLinecap="round"
            strokeDasharray={c} strokeDashoffset={c * (1 - left / CHECKIN_WINDOW)} transform="rotate(-90 32 32)" />
          <text x="32" y="38" textAnchor="middle" fontSize="18" fontWeight="800" fill="currentColor">{left}</text>
        </svg>
        <span className="small">秒後自動更新。截圖或轉傳的入場碼會過期。</span>
      </div>
      <button className="btn ghost block" style={{ marginTop: 12 }} onClick={() => setBright((b) => !b)}>
        {bright ? "恢復一般顯示" : "調亮螢幕（入場時使用）"}
      </button>
      <details className="small" style={{ marginTop: 10, textAlign: "left" }}>
        <summary>沒有相機時，可複製入場碼文字給驗票人員</summary>
        <code>{code}</code>
      </details>
      </div>
    </div>
  );
}

// 入場金鑰只存在這個分頁（sessionStorage），依網路、合約、票號、持有人區分
const keyName = (cfg, tokenId, holder) => `fairticket.entrykey.${cfg.chainId}.${cfg.contract}.${tokenId}.${holder}`.toLowerCase();

function loadEntryKey(cfg, tokenId, holder, now) {
  try {
    const v = JSON.parse(sessionStorage.getItem(keyName(cfg, tokenId, holder)) || "null");
    if (!v || now >= v.validUntil - 60) return null;
    return { wallet: new Wallet(v.pk), validUntil: v.validUntil, auth: v.auth };
  } catch {
    return null;
  }
}

function saveEntryKey(cfg, tokenId, holder, v) {
  try {
    sessionStorage.setItem(keyName(cfg, tokenId, holder), JSON.stringify(v));
  } catch {
    /* 無痕模式：只存在記憶體，重新整理後需重新授權 */
  }
}
