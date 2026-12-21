import { isId } from "../lib/ids";
// F5 入場碼：每 30 秒簽出新的 QR code（CK-1）
// 示範帳號／匯入私鑰：錢包直接簽（FT1）。MetaMask：錢包簽一次授權給手機上的臨時入場金鑰，之後由金鑰簽（FT2）。
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { QRCodeSVG } from "qrcode.react";
import { useApp, useLoad, useNow } from "../lib/app";
import { getEventMeta } from "../lib/api";
import { loadEvent, ticketNo, zoneInfo, zoneLabel } from "../lib/chain";
import { areaOfSeat } from "../lib/tiers";
import { posterSrc } from "../data/photos";
import { Wallet } from "ethers";
import { CHECKIN_WINDOW, MAX_ENTRY_KEY_TTL, signEntryCode, signEntryCodeWithKey, signEntryKeyAuth, windowOf } from "../lib/signing";
import { accountLabel, ErrorBox, Loading, NeedAccount } from "../components/ui";

export default function EntryCode() {
  return (
    <div className="page narrow entry-page">
      <NeedAccount>
        <Content />
      </NeedAccount>
    </div>
  );
}

function Content() {
  const { tokenId } = useParams();
  const { contract, cfg, signer, address, account } = useApp();
  const holder = accountLabel(cfg, account, address);
  const now = useNow();
  const [code, setCode] = useState(null);
  const signedWindow = useRef(null);

  const { data, error, loading } = useLoad(async () => {
    if (!isId(tokenId)) return null;
    const t = await contract.tickets(tokenId);
    if (Number(t.eventId) === 0) return null;
    const owner = await contract.ownerOf(tokenId).catch(() => null);
    const [meta, ev] = await Promise.all([getEventMeta(Number(t.eventId)), loadEvent(contract, Number(t.eventId))]);
    const zone = Number(t.zone), seatNo = Number(t.seat);
    const at = seatNo ? areaOfSeat(zoneInfo(meta, ev, zone).areas, seatNo) : null;
    const obstructed = meta?.zones?.[zone]?.obstructed;
    return {
      eventId: Number(t.eventId), used: t.used, owner, title: meta?.title, venue: meta?.venue, poster: posterSrc(meta?.poster_url), startTime: ev?.startTime,
      zoneName: `${zoneLabel(meta, ev, zone)}${at ? ` ${at.area}` : ""}`,
      seat: seatNo ? `${String(at ? at.seat : seatNo).padStart(3, "0")}${t.companion ? "（陪同）" : ""}` : "配位中",
      onePerHolder: ev?.onePerHolder, obstructed,
    };
  }, [tokenId]);

  const window_ = windowOf(now);
  // 驗票通過後手機上要馬上看到「已入場」：顯示入場碼期間每 4 秒查一次是否已核銷
  const [usedLive, setUsedLive] = useState(false);
  useEffect(() => {
    if (!data || data.used || usedLive) return;
    const t = setInterval(() => contract.tickets(tokenId).then((x) => x.used && setUsedLive(true)).catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [data, usedLive, contract, tokenId]);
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

  // 開著入場碼時保持螢幕常亮
  useEffect(() => {
    let lock;
    if (navigator.wakeLock) navigator.wakeLock.request("screen").then((l) => (lock = l)).catch(() => {});
    return () => lock?.release?.();
  }, []);

  if (loading && !data) return <Loading shape="ticket" />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="notice">{isId(tokenId) ? "查無此票" : "找不到這張票"}</div>;
  if (!isOwner) return <div className="notice bad">這張票不在你的錢包裡。<Link to="/me">回到我的票券</Link></div>;
  if (data.used || usedLive) return (
    <div className="entry-used" role="status">
      <span className="entry-used-mark" aria-hidden>✓</span>
      <b>已入場</b>
      <span>這張票已經核銷，入場碼不再顯示。</span>
      <Link to="/me">回到我的票券</Link>
    </div>
  );

  const left = CHECKIN_WINDOW - (now % CHECKIN_WINDOW);
  const d = data.startTime ? new Date(data.startTime * 1000) : null;
  const when = d && `${d.getMonth() + 1}/${d.getDate()}（${d.toLocaleString("zh-TW", { weekday: "narrow" })}）${d.toLocaleString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  if (useKey && !keyState?.wallet) {
    return (
      <div className="epass">
        <div className="pass-top"><Link to="/me" className="pass-back">← 我的票券</Link></div>
        <div className="pass-poster">
          {data.poster && <img src={data.poster} alt="" />}
          <div className="pass-title">
            <h2>{data.title || `活動 #${data.eventId}`}</h2>
            <p>{[when, data.venue].filter(Boolean).join("・")}</p>
          </div>
        </div>
        <div className="pass-stub pass-auth">
          <p>請在到了驗票口再授權，約 13 分鐘後失效，不會花費任何款項。</p>
          {keyState?.error && <p className="pass-auth-error" role="alert">{keyState.error}</p>}
          <button type="button" className="btn block" onClick={authorizeDevice}>授權這支手機產生入場碼</button>
        </div>
      </div>
    );
  }

  return (
    <div className="epass">
      <div className="pass-top">
        <Link to="/me" className="pass-back">← 我的票券</Link>
        <span>螢幕亮度調到最高</span>
      </div>
      <div className="pass-poster">
        {data.poster && <img src={data.poster} alt="" />}
        <div className="pass-title">
          <h2>{data.title || `活動 #${data.eventId}`}</h2>
          <p>{[when, data.venue].filter(Boolean).join("・")}</p>
        </div>
      </div>
      <div className="pass-stub">
        <div className="qr-wrap">
          {code ? <QRCodeSVG value={code} size={232} level="M" marginSize={2} title="入場碼，給驗票人員掃描" /> : <div className="qr-wait">產生中…</div>}
        </div>
        <div className="pass-timer" role="timer" aria-label={`${left} 秒後更新`}>
          <span className="pass-bar"><span style={{ width: `${(left / CHECKIN_WINDOW) * 100}%` }} /></span>
          <span>{left} 秒後自動更新・截圖約 1 分鐘失效</span>
        </div>
        <dl className="pass-info">
          <div><dt>持票人</dt><dd>{holder}</dd></div>
          <div><dt>區</dt><dd>{data.zoneName}</dd></div>
          <div><dt>座號</dt><dd>{data.seat}</dd></div>
        </dl>
        {data.obstructed && <p className="pass-note">這區視線部分受限</p>}
      </div>
      <p className="pass-foot">票號 {ticketNo(tokenId)}{data.onePerHolder && "・本場一人只能入場一張"}</p>
      <details className="small pass-raw">
        <summary>入場碼文字</summary>
        <code>{code}</code>
      </details>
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
