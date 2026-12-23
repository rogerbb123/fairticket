import { lazy, Suspense, useEffect, useState } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { useApp } from "./lib/app";
import { HAS_MODES, siteMode } from "./lib/config";
import { useNavSlider } from "./lib/motion";
import { AccountPicker, EmptyState, Loading, Toast } from "./components/ui";
import ErrorBoundary from "./components/ErrorBoundary";
import Home from "./pages/Home";
import EventPage from "./pages/EventPage";
import EventSearch from "./components/EventSearch";
import SiteFooter from "./components/SiteFooter";
import Inbox from "./components/Inbox";

// 首頁與活動頁直接打包（粉絲最常開）；其他頁面用到才載入，手機第一次開啟比較快
const Events = lazy(() => import("./pages/Events"));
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
const RedTeam = lazy(() => import("./pages/RedTeam"));
const About = lazy(() => import("./pages/About"));
const AttackLab = lazy(() => import("./pages/AttackLab"));

export default function App() {
  const { cfg, bootError, isLocal, chainNow } = useApp();
  const loc = useLocation();
  const area = loc.pathname.startsWith("/org") ? "org" : loc.pathname.startsWith("/gate") ? "gate" : loc.pathname.startsWith("/live") ? "live" : "fan";
  const staff = area !== "fan"; // 主辦方後台、驗票、幕後：工作人員用，導覽列換成工作人員的選單
  // 單場活動頁（/e/…）也算在「活動」底下
  const onEvents = ({ isActive }) => (isActive || loc.pathname.startsWith("/e/") ? "active" : "");
  // 粉絲端、主辦方後台、驗票與幕後皆為暖棕暗場：色彩變數掛在 <html data-area>
  useEffect(() => { document.documentElement.dataset.area = area; }, [area]);
  // 換頁回到頂端（活動卡片展開成活動頁時要從頂端開始）
  useEffect(() => { if (!loc.hash) window.scrollTo(0, 0); }, [loc.pathname, loc.hash]);

  return (
    <>
      {/* 粉絲端：品牌、主選單（電腦版；手機在底部分頁列）、活動搜尋、帳號。工作人員入口在頁尾與帳號選單 */}
      <header className={`topbar${staff ? " is-staff" : ""}`}>
        <NavLink to="/" className="brand" aria-label="FairTicket 首頁">
          <img className="brand-mark" src="/mascot.webp" alt="" width="34" height="34" />FairTicket
        </NavLink>
        {/* 一眼看出現在是測試幣還是真實身分（評審分享畫面時也看得到） */}
        {HAS_MODES && <span className={`site-mode-badge ${siteMode()}`}>{siteMode() === "demo" ? "體驗模式・測試幣" : "真實模式・ME ID"}</span>}
        {staff ? (
          <SlideNav className="rolelinks" label="工作人員">
            <NavLink to="/org">主辦方</NavLink>
            <NavLink to="/gate">驗票</NavLink>
            <NavLink to="/live">幕後</NavLink>
          </SlideNav>
        ) : (
          <SlideNav className="sitenav" label="主選單">
            <NavLink to="/events" className={onEvents}>活動</NavLink>
            <NavLink to="/me">我的票券</NavLink>
            <NavLink to="/check">票券查詢</NavLink>
            <NavLink to="/wallet">錢包</NavLink>
            <NavLink to="/about">平台資訊</NavLink>
          </SlideNav>
        )}
        {staff ? <Link to="/" className="btn small ghost press staff-exit">回售票網站</Link> : <EventSearch />}
        <AccountPicker />
      </header>

      {isLocal && <ChainClock chainNow={chainNow} />}
      <main className={`shell area-${area}`}>
        {bootError && <div className="notice bad" style={{ marginTop: 16 }}>{bootError}</div>}
        {!cfg && !bootError && <Loading text="連線中…" />}
        {cfg && <Inbox />}
        {cfg && (
          <ErrorBoundary key={loc.pathname}><Suspense fallback={<Loading />}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/events" element={<Events />} />
            <Route path="/e/:id" element={<EventPage />} />
            <Route path="/e/:id/buy" element={<EventPage buy />} />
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
            <Route path="/redteam" element={<RedTeam />} />
            <Route path="/about" element={<About />} />
            <Route path="/lab" element={<AttackLab />} />
            <Route path="/check/:tokenId" element={<CheckTicket />} />
            <Route path="*" element={<div className="page narrow"><EmptyState title="找不到這個頁面" text="網址可能打錯了，或這場活動在另一個模式（體驗／真實）。"><Link to="/" className="btn press">回首頁</Link></EmptyState></div>} />
          </Routes>
          </Suspense></ErrorBoundary>
        )}
      </main>

      {(!staff || area === "org") && <SiteFooter />}
      {/* 手機版主選單：底部分頁列（電腦版在導覽列） */}
      {!staff && (
        <SlideNav className="tabbar" label="主選單">
          <NavLink to="/" end>首頁</NavLink>
          <NavLink to="/events" className={onEvents}>活動</NavLink>
          <NavLink to="/me">票券</NavLink>
          <NavLink to="/check">查票</NavLink>
          <NavLink to="/wallet">錢包</NavLink>
        </SlideNav>
      )}
      <Toast />
    </>
  );
}

/** 主選單：目前頁面的指示條會從上一個項目滑過來 */
function SlideNav({ className, label, children }) {
  const { pathname } = useLocation();
  const ref = useNavSlider(pathname);
  return <nav ref={ref} className={`slide-nav ${className}`} aria-label={label}>{children}</nav>;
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
      <span>（{days >= 1 ? `比現實快約 ${days} 天` : "與現實不同"}，本機 demo 會把鏈上時間往前推，讓活動走到各個階段；網站上的日期與倒數都以這個時間為準）</span>
    </div>
  );
}
