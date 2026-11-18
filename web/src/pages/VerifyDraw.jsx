// P1 抽選驗證：任何人用公開的種子與開獎區塊雜湊重算中籤名單，與鏈上結果比對（LT-8）
// 分批搶購：用每一批的區塊雜湊重算洗牌順序，與合約實際的配位順序比對
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useApp, useLoad } from "../lib/app";
import { getEventMeta } from "../lib/api";
import { loadEvent, loadQueue, queryLogs, short, zoneInfo } from "../lib/chain";
import { allocate, batchRandomness, computeRandomness, NONE, shuffle, shuffleBatch } from "../lib/signing";
import { ErrorBox, Loading } from "../components/ui";
import { TransparencyReport } from "../components/Transparency";

export default function VerifyDraw() {
  const { id } = useParams();
  const { contract, provider, refresh, cfg } = useApp();
  const [showAll, setShowAll] = useState(false);
  const LIMIT = 20;
  const { data, error, loading } = useLoad(async () => {
    const ev = await loadEvent(contract, id);
    if (!ev) return null;
    const meta = await getEventMeta(id);
    if (ev.mode === "batch") return { ev, meta, batch: await verifyBatches(contract, provider, cfg, ev) };
    const [regs, joins, revealed] = await Promise.all([
      queryLogs(contract, contract.filters.Registered(id), cfg.deployBlock),
      queryLogs(contract, contract.filters.QueueJoined(id), cfg.deployBlock),
      queryLogs(contract, contract.filters.SeedRevealed(id), cfg.deployBlock),
    ]);
    if (!revealed.length) return { ev, meta, pending: true };
    const { seed, blockHash, randomness } = revealed[0].args;
    const drawBlock = await provider.getBlock(ev.drawBlock);
    // 登記順序（Registered 事件的 position 由小到大）
    const original = regs.map((l) => ({ pos: Number(l.args.position), wallet: l.args.wallet, pref1: Number(l.args.pref1), pref2: Number(l.args.pref2) })).sort((a, b) => a.pos - b.pos);
    const R = computeRandomness(seed, drawBlock.hash);
    const order = shuffle(original, R);
    const alloc = allocate(order, ev.zones.map((z) => z.supply));
    const recomputed = order.map((o) => o.wallet);
    const chainQ = (await loadQueue(contract, id, 0)).slice(0, original.length);
    const match = recomputed.length === chainQ.length && recomputed.every((w, i) => w === chainQ[i].wallet) && alloc.every((a, i) => a === chainQ[i].assigned);
    return {
      ev, meta, seed, blockHash, chainBlockHash: drawBlock.hash, randomness, R, recomputed, match, order,
      lateJoins: joins.length, original, alloc,
    };
  }, [id]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="page notice">找不到此活動</div>;
  const { ev, meta } = data;
  if (data.batch) return <BatchVerify ev={ev} meta={meta} result={data.batch} refresh={refresh} />;

  return (
    <div className="page mid">
      <h1>抽選驗證</h1>
      <p className="muted">{meta?.title || `活動 #${ev.id}`} · 這頁在你的瀏覽器裡重算抽選，不依賴 FairTicket 的伺服器說法。</p>
      {data.pending ? (
        <div className="notice">主辦方還沒公開種子，開獎後再回來驗證。</div>
      ) : (
        <>
          <div className={`notice ${data.match && data.R === data.randomness && data.blockHash === data.chainBlockHash ? "ok" : "bad"}`} style={{ marginBottom: 14 }}>
            {data.match && data.R === data.randomness
              ? `✓ 驗證通過：用公開的種子與開獎區塊重算出的 ${data.recomputed.length} 人順序${ev.zones.length > 1 ? "與志願配位" : ""}，和鏈上結果完全一致。`
              : "✗ 驗證失敗：重算結果與鏈上不一致，請回報主辦方與 FairTicket。"}
          </div>
          <div className="card">
            <h2>公開資料</h2>
            <ul className="list small">
              <li>種子承諾（建立活動時寫入）<br /><code>{ev.seedCommit}</code></li>
              <li>公開的種子<br /><code>{data.seed}</code></li>
              <li>開獎區塊 #{ev.drawBlock} 的區塊雜湊<br /><code>{data.chainBlockHash}</code></li>
              <li>亂數 R = keccak256(種子, 區塊雜湊)<br /><code>{data.R}</code></li>
            </ul>
            <p className="hint">主辦方在看到登記名單前就承諾了種子；開獎區塊在登記截止後才產生，所以沒有人能事先算出結果。</p>
          </div>
          <div className="card">
            <h2>中籤名單（共 {data.alloc.filter((a) => a !== NONE).length} 名）</h2>
            <div className="scroll-x">
              <table className="table">
                <thead><tr><th>順位</th><th>錢包</th>{ev.zones.length > 1 && <th>志願</th>}<th>結果</th></tr></thead>
                <tbody>
                  {(showAll ? data.recomputed : data.recomputed.slice(0, LIMIT)).map((w, i) => (
                    <tr key={i}>
                      <td>{i + 1}</td><td><code>{short(w)}</code></td>
                      {ev.zones.length > 1 && <td>{[data.order[i].pref1, data.order[i].pref2].filter((z) => z !== NONE).map((z) => zoneInfo(meta, ev, z).name).join(" → ")}</td>}
                      <td>{data.alloc[i] === NONE ? "候補" : ev.zones.length > 1 ? `中籤：${zoneInfo(meta, ev, data.alloc[i]).name}` : "中籤"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.recomputed.length > LIMIT && (
              <button className="btn ghost small" style={{ marginTop: 8 }} onClick={() => setShowAll((v) => !v)}>
                {showAll ? "只顯示前 20 名" : `顯示全部 ${data.recomputed.length} 名`}
              </button>
            )}
            {data.lateJoins > 0 && <p className="hint">另有 {data.lateJoins} 人在抽選後加入候補，排在名單尾端，不影響抽選。</p>}
          </div>
          <button className="btn ghost block" onClick={refresh}>重新驗證</button>
          <p className="hint center">也可以用命令列驗證：<code>node scripts/verify-draw.js {ev.id}</code></p>
        </>
      )}
      <TransparencyReport eventId={ev.id} />
      <p className="center small"><Link to={`/e/${ev.id}`}>← 回到活動頁</Link></p>
    </div>
  );
}

// ═════════════ 分批搶購驗證 ═════════════

/**
 * 每一批：
 *   1. 亂數 = keccak256(錨定區塊的雜湊, 活動編號, 批次)：錨定區塊雜湊由瀏覽器自己向鏈查詢
 *   2. 依下單順序（Ordered 事件）洗牌，得到應有的配位順序
 *   3. 與合約實際的處理順序（OrderFilled／OrderRefunded 事件的先後）比對
 */
async function verifyBatches(contract, provider, cfg, ev) {
  const f = contract.filters;
  const [ordered, anchored, rands, filled, refunded, settled] = await Promise.all([
    queryLogs(contract, f.Ordered(ev.id), cfg.deployBlock),
    queryLogs(contract, f.BatchAnchored(ev.id), cfg.deployBlock),
    queryLogs(contract, f.BatchRandomness(ev.id), cfg.deployBlock),
    queryLogs(contract, f.OrderFilled(ev.id), cfg.deployBlock),
    queryLogs(contract, f.OrderRefunded(ev.id), cfg.deployBlock),
    queryLogs(contract, f.BatchSettled(ev.id), cfg.deployBlock),
  ]);
  const byPos = (a, b) => a.blockNumber - b.blockNumber || a.index - b.index;
  const key = (a) => `${a.wallet.toLowerCase()}|${a.zone}|${a.qty}`;
  const batches = new Map();
  for (const l of ordered.sort(byPos)) {
    const b = Number(l.args.batch);
    if (!batches.has(b)) batches.set(b, { batch: b, orders: [] });
    batches.get(b).orders.push({ wallet: l.args.wallet, zone: Number(l.args.zone), qty: Number(l.args.qty) });
  }
  const outcomes = [...filled.map((l) => ({ l, ok: true })), ...refunded.map((l) => ({ l, ok: false }))].sort((x, y) => byPos(x.l, y.l));
  const done = new Set(settled.map((l) => Number(l.args.batch)));
  const out = [];
  for (const b of [...batches.values()].sort((x, y) => x.batch - y.batch)) {
    const results = outcomes.filter((o) => Number(o.l.args.batch) === b.batch).map((o) => ({ wallet: o.l.args.wallet, zone: Number(o.l.args.zone), qty: Number(o.l.args.qty), ok: o.ok }));
    const row = { batch: b.batch, n: b.orders.length, settled: done.has(b.batch), results };
    if (!row.settled) {
      out.push(row);
      continue;
    }
    if (b.orders.length > 1) {
      const r = rands.find((x) => Number(x.args.batch) === b.batch);
      // 最後一次錨定（超過 256 個區塊沒人結算時會重新錨定）
      const anchor = anchored.filter((x) => Number(x.args.batch) === b.batch && byPos(x, r) < 0).sort(byPos).pop();
      const block = await provider.getBlock(Number(anchor.args.anchorBlock));
      row.anchorBlock = Number(anchor.args.anchorBlock);
      row.blockHash = block.hash;
      row.randomness = batchRandomness(block.hash, ev.id, b.batch);
      row.randOk = row.randomness === r.args.randomness && block.hash === r.args.blockHash;
      row.expected = shuffleBatch(b.orders, row.randomness);
    } else {
      row.randOk = true;
      row.expected = b.orders;
    }
    row.orderOk = row.expected.length === results.length && row.expected.every((o, i) => key(o) === key(results[i]));
    out.push(row);
  }
  return out;
}

function BatchVerify({ ev, meta, result, refresh }) {
  const checked = result.filter((r) => r.settled);
  const allOk = checked.length > 0 && checked.every((r) => r.randOk && r.orderOk);
  return (
    <div className="page mid">
      <h1>配位驗證</h1>
      <p className="muted">{meta?.title || `活動 #${ev.id}`} · 這頁在你的瀏覽器裡重算每一批的配位順序，不依賴 FairTicket 的伺服器說法。</p>
      <div className={`notice ${checked.length === 0 ? "" : allOk ? "ok" : "bad"}`} style={{ marginBottom: 14 }}>
        {checked.length === 0
          ? "還沒有已結算的批次。"
          : allOk
            ? `✓ 驗證通過：${checked.length} 批的配位順序都和用區塊雜湊重算的結果一致。`
            : "✗ 驗證失敗：有批次的配位順序與重算結果不一致，請回報主辦方與 FairTicket。"}
      </div>
      <div className="card flat">
        <h2>怎麼算的</h2>
        <ol className="small">
          <li>開賣後每 {ev.batchSecs} 秒為一批，早一批的訂單一定先處理。</li>
          <li>一批結束後，第一筆結算交易會「錨定」當下的區塊；這個區塊的雜湊在下單時還不存在，沒人能事先知道。</li>
          <li>亂數 = keccak256(錨定區塊雜湊, 活動編號, 批次)，用它把這一批的訂單洗牌，依序配位；剩餘張數不夠的訂單全額退款。</li>
        </ol>
      </div>
      {result.map((r) => (
        <div className="card" key={r.batch}>
          <div className="row between">
            <h3 style={{ margin: 0 }}>第 {r.batch + 1} 批 · {r.n} 筆訂單</h3>
            {!r.settled ? <span className="badge brand">尚未結算</span> : r.randOk && r.orderOk ? <span className="badge ok">✓ 一致</span> : <span className="badge bad">✗ 不一致</span>}
          </div>
          {r.blockHash && <p className="small muted" style={{ marginTop: 6 }}>錨定區塊 #{r.anchorBlock}<br /><code>{r.randomness}</code></p>}
          {r.n === 1 && r.settled && <p className="small muted" style={{ marginTop: 6 }}>只有一筆訂單，不需要洗牌。</p>}
          {r.settled && (
            <div className="scroll-x">
              <table className="table">
                <thead><tr><th>順序</th><th>錢包</th><th>票區</th><th>張數</th><th>結果</th></tr></thead>
                <tbody>
                  {r.results.map((o, i) => (
                    <tr key={i}><td>{i + 1}</td><td><code>{short(o.wallet)}</code></td><td>{zoneInfo(meta, ev, o.zone).name}</td><td>{o.qty}</td><td>{o.ok ? "配位" : "售完退款"}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
      <button className="btn ghost block" onClick={refresh}>重新驗證</button>
      <TransparencyReport eventId={ev.id} />
      <p className="center small"><Link to={`/e/${ev.id}`}>← 回到活動頁</Link></p>
    </div>
  );
}
