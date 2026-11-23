import { lazy, Suspense, useEffect, useState } from "react";
import { NavLink, Route, Routes, useLocation } from "react-router-dom";
import { useApp } from "./lib/app";
import { AccountPicker, Loading, Toast } from "./components/ui";
import Home from "./pages/Home";
import EventPage from "./pages/EventPage";

// 首頁與活動頁直接打包（粉絲最常開）；其他頁面用到才載入，手機第一次開啟比較快
const MyTickets = lazy(() => import("./pages/MyTickets"));
const EntryCode = lazy(() => import("./pages/EntryCode"));
const ManageTicket = lazy(() => import("./pages/ManageTicket"));
const WalletPage = lazy(() => import("./pages/WalletPage"));
const OrgEvents = lazy(() => import("./pages/OrgEvents"));
const OrgCreate = lazy(() => import("./pages/OrgCreate"));
const OrgManage = lazy(() => import("./pages/OrgManage"));
const OrgRisk = lazy(() => import("./pages/OrgRisk"));
const GateScan = lazy(() => import("./pages/GateScan"));
const VerifyDraw = lazy(() => import("./pages/VerifyDraw"));
const CheckTicket = lazy(() => import("./pages/CheckTicket"));
const Live = lazy(() => import("./pages/Live"));

export default function App() {
  const { cfg, bootError, isLocal, chainNow } = useApp();
  const loc = useLocation();
  const area = loc.pathname.startsWith("/org") ? "org" : loc.pathname.startsWith("/gate") ? "gate" : loc.pathname.startsWith("/live") ? "live" : "fan";
  // 粉絲端與幕後是暗場（舞台燈），主辦方後台與驗票是淺色：色彩變數掛在 <html data-area>
  useEffect(() => { document.documentElement.dataset.area = area; }, [area]);
  // 換頁回到頂端（活動卡片展開成活動頁時要從頂端開始）
  useEffect(() => { if (!loc.hash) window.scrollTo(0, 0); }, [loc.pathname, loc.hash]);

  return (
    <>
      <header className="topbar">
        <NavLink to="/" className="brand">
          <img className="brand-mark" src="/mascot.webp" alt="" width="34" height="34" />FairTicket
        </NavLink>
        <nav className="rolelinks" aria-label="角色">
          <NavLink to="/" className={area === "fan" ? "active" : ""}>粉絲</NavLink>
          <NavLink to="/org" className={area === "org" ? "active" : ""}>主辦方</NavLink>
          <NavLink to="/gate" className={area === "gate" ? "active" : ""}>驗票</NavLink>
          <NavLink to="/live" className={area === "live" ? "active" : ""}>幕後</NavLink>
        </nav>
        <AccountPicker />
      </header>

      {isLocal && <ChainClock chainNow={chainNow} />}
      <main className={`shell area-${area}`}>
        {bootError && <div className="notice bad" style={{ marginTop: 16 }}>無法連線到 FairTicket 服務：{bootError}。請確認身分驗證服務已啟動。</div>}
        {!cfg && !bootError && <Loading text="連線中…" />}
        {cfg && (
          <Suspense fallback={<Loading />}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/e/:id" element={<EventPage />} />
            <Route path="/me" element={<MyTickets />} />
            <Route path="/ticket/:tokenId" element={<EntryCode />} />
            <Route path="/ticket/:tokenId/manage" element={<ManageTicket />} />
            <Route path="/wallet" element={<WalletPage />} />
            <Route path="/org" element={<OrgEvents />} />
            <Route path="/org/new" element={<OrgCreate />} />
            <Route path="/org/:id" element={<OrgManage />} />
            <Route path="/org/:id/risk" element={<OrgRisk />} />
            <Route path="/gate" element={<GateScan />} />
            <Route path="/verify/:id" element={<VerifyDraw />} />
            <Route path="/check" element={<CheckTicket />} />
            <Route path="/live" element={<Live />} />
            <Route path="/check/:tokenId" element={<CheckTicket />} />
            <Route path="*" element={<p className="page">找不到這個頁面。</p>} />
          </Routes>
          </Suspense>
        )}
      </main>

      {area === "fan" && (
        <nav className="tabbar" aria-label="粉絲選單">
          <NavLink to="/" end>活動</NavLink>
          <NavLink to="/me">我的票券</NavLink>
          <NavLink to="/check">查票</NavLink>
          <NavLink to="/wallet">錢包</NavLink>
        </nav>
      )}
      <Toast />
    </>
  );
}

/** 本機 demo 鏈的時間會被「快轉」按鈕推到未來；頁面上的日期、倒數都以鏈上時間為準，這裡明確告訴使用者 */
function ChainClock({ chainNow }) {
  const [t, setT] = useState(chainNow());
  useEffect(() => {
    const id = setInterval(() => setT(chainNow()), 1000);
    return () => clearInterval(id);
  }, [chainNow]);
  const ahead = t - Date.now() / 1000;
  if (Math.abs(ahead) < 600) return null;
  const d = new Date(t * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const days = Math.round(ahead / 86400);
  return (
    <div className="chain-clock" role="note">
      本機 demo 鏈的時間：<b>{d.getFullYear()}/{pad(d.getMonth() + 1)}/{pad(d.getDate())} {pad(d.getHours())}:{pad(d.getMinutes())}</b>
      <span>（{days >= 1 ? `比現實快約 ${days} 天` : "與現實不同"}，因為按過「快轉」；網站上的日期與倒數都以這個時間為準）</span>
    </div>
  );
}
