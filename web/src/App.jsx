import { lazy, Suspense } from "react";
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

export default function App() {
  const { cfg, bootError } = useApp();
  const loc = useLocation();
  const area = loc.pathname.startsWith("/org") ? "org" : loc.pathname.startsWith("/gate") ? "gate" : "fan";

  return (
    <>
      <header className="topbar">
        <NavLink to="/" className="brand">
          <span className="brand-mark" aria-hidden>F</span>FairTicket
        </NavLink>
        <nav className="rolelinks" aria-label="角色">
          <NavLink to="/" className={area === "fan" ? "active" : ""}>粉絲</NavLink>
          <NavLink to="/org" className={area === "org" ? "active" : ""}>主辦方</NavLink>
          <NavLink to="/gate" className={area === "gate" ? "active" : ""}>驗票</NavLink>
        </nav>
        <AccountPicker />
      </header>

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
