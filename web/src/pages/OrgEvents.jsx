// O1 主辦方活動列表
import { Link } from "react-router-dom";
import { useApp, useLoad } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { fmtTime, loadAllEvents, priceRange } from "../lib/chain";
import { ErrorBox, Loading, ModeBadge, NeedAccount, StatusBadge } from "../components/ui";

export default function OrgEvents() {
  return (
    <div className="page wide">
      <div className="row between">
        <h1 style={{ margin: 0 }}>主辦方後台</h1>
        <Link to="/org/new" className="btn small">＋ 建立活動</Link>
      </div>
      <p className="muted">規則寫在合約裡：限購、原價轉讓、核銷都由程式自動執行，已發行的規則連主辦方也改不了。</p>
      <NeedAccount text="請先在右上角選擇主辦方帳號">
        <List />
      </NeedAccount>
    </div>
  );
}

function List() {
  const { contract, address } = useApp();
  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const title = Object.fromEntries(metas.map((m) => [Number(m.event_id), m.title]));
    return events.filter((e) => e.organizer.toLowerCase() === address.toLowerCase()).map((e) => ({ ...e, title: title[e.id] })).reverse();
  }, [address]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data.length) return <div className="notice">這個帳號還沒有建立活動。</div>;
  return data.map((e) => (
    <Link key={e.id} to={`/org/${e.id}`} className="card" style={{ display: "block", color: "inherit" }}>
      <div className="row between">
        <h2 style={{ margin: 0 }}>{e.title || `活動 #${e.id}`}</h2>
        <div className="row" style={{ gap: 6 }}><ModeBadge ev={e} /><StatusBadge ev={e} /></div>
      </div>
      <div className="row small" style={{ marginTop: 8 }}>
        <span className="badge">#{e.id}</span>
        <span className="badge">{priceRange(e)}</span>
        {e.mode === "batch" ? <span className="badge">已售 {e.sold}/{e.supply} 張</span> : <><span className="badge">{e.supply} 張</span><span className="badge">{e.entrants} 人登記</span></>}
        <span className="badge">{fmtTime(e.startTime)} 開始</span>
      </div>
    </Link>
  ));
}
