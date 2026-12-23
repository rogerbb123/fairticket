// O1 主辦方活動列表
import { Link } from "react-router-dom";
import { useApp, useLoad } from "../lib/app";
import { listEventMeta } from "../lib/api";
import { fmtTime, loadAllEvents, mec, priceRange } from "../lib/chain";
import Mascot from "../components/Mascot";
import { posterSrc } from "../data/photos";
import { EmptyState, ErrorBox, Loading, ModeBadge, NeedAccount, StatusBadge } from "../components/ui";
import { CountUp } from "../lib/motion";

export default function OrgEvents() {
  return (
    <div className="page wide">
      <div className="row between">
        <h1 style={{ margin: 0 }}>主辦方後台</h1>
        <Link to="/org/new" className="btn press">建立活動</Link>
      </div>
      <p className="muted">規則寫在合約裡：限購、原價轉讓、核銷都由程式自動執行，已發行的規則連主辦方也改不了。</p>
      <NeedAccount text="請先選擇主辦方帳號">
        <List />
      </NeedAccount>
    </div>
  );
}

function List() {
  const { contract, address } = useApp();
  const { data, error, loading } = useLoad(async () => {
    const [events, metas] = await Promise.all([loadAllEvents(contract), listEventMeta().catch(() => [])]);
    const metaOf = Object.fromEntries(metas.map((m) => [Number(m.event_id), m]));
    const mine = events.filter((e) => e.organizer.toLowerCase() === address.toLowerCase()).reverse();
    const escrows = await Promise.all(mine.map((e) => contract.escrow(e.id).catch(() => 0n)));
    return mine.map((e, i) => ({ ...e, meta: metaOf[e.id], title: metaOf[e.id]?.title, escrow: escrows[i] }));
  }, [address]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data.length) return <EmptyState title="這個帳號還沒有建立活動" text="建立後，銷售狀況、開獎與 AI 風險分析都在這裡。"><Link to="/org/new" className="btn press">建立第一場活動</Link></EmptyState>;
  const paid = data.reduce((n, e) => n + Number(e.mode === "batch" ? e.orders : e.entrants), 0);
  const escrow = data.reduce((n, e) => n + e.escrow, 0n);
  return (
    <>
      <dl className="org-summary">
        <div><dt>場次</dt><dd><CountUp value={data.length} intro /></dd></div>
        <div><dt>登記與訂單</dt><dd><CountUp value={paid} intro /></dd></div>
        <div><dt>總張數</dt><dd><CountUp value={data.reduce((n, e) => n + Number(e.supply), 0)} intro /></dd></div>
        <div><dt>代管中</dt><dd className="small-v">{mec(escrow)}</dd></div>
      </dl>
      <div className="org-rows">
        {data.map((e) => {
          const poster = posterSrc(e.meta?.poster_url);
          const sold = e.mode === "batch" ? Number(e.sold) : Math.min(Number(e.entrants), Number(e.supply));
          const pct = e.supply ? Math.round((sold / Number(e.supply)) * 100) : 0;
          return (
            <Link key={e.id} to={`/org/${e.id}`} className="org-row">
              <span className="org-row-art">{poster ? <img src={poster} alt="" loading="lazy" /> : <Mascot />}</span>
              <span className="org-row-main">
                <b>{e.title || `活動 #${e.id}`}</b>
                <span className="org-row-tags"><ModeBadge ev={e} /><StatusBadge ev={e} /></span>
              </span>
              <span className="org-row-when">{fmtTime(e.startTime)}</span>
              <span className="org-row-sale">
                <span className="org-row-num">{e.mode === "batch" ? `${sold}／${e.supply} 張` : `${e.entrants} 人登記／${e.supply} 張${e.entrants > e.supply ? `（${(e.entrants / e.supply).toFixed(1)} 倍）` : ""}`}</span>
                <span className="org-meter" aria-hidden><i style={{ transform: `scaleX(${Math.min(1, pct / 100)})` }} /></span>
              </span>
              <span className="org-row-price">{priceRange(e)}</span>
            </Link>
          );
        })}
      </div>
    </>
  );
}
