import { isId } from "../lib/ids";
// P1 抽選驗證：任何人用公開的種子與開獎區塊雜湊重算中籤名單，與鏈上結果比對（LT-8）
// 分批搶購：用每一批的區塊雜湊重算洗牌順序，與合約實際的配位順序比對
// 呈現由淺到深三層：結論（含「你的結果」）→ 流程圖說明為什麼沒辦法作弊（每步以鏈上時間核對先後）→ 原始資料（收起來，給想自己重算的人）
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Check, ShieldAlert, ShieldCheck } from "lucide-react";
import { useApp, useLoad } from "../lib/app";
import { getEventMeta } from "../lib/api";
import { batchName, fmtTime, loadEvent, queryLogs, short, zoneInfo } from "../lib/chain";
import { batchRandomness, NONE, shuffleBatch } from "../lib/signing";
import { verifyDraw } from "../lib/drawVerification";
import { ErrorBox, Loading } from "../components/ui";
import FlowSteps from "../components/FlowSteps";
import { TransparencyReport } from "../components/Transparency";

const blockTime = async (provider, n) => Number((await provider.getBlock(Number(n)))?.timestamp ?? 0) || null;

export default function VerifyDraw() {
  const { id } = useParams();
  const { contract, provider, refresh, cfg, address } = useApp();
  const { data, error, loading } = useLoad(async () => {
    if (!isId(id)) return null;
    const ev = await loadEvent(contract, id);
    if (!ev) return null;
    const meta = await getEventMeta(id);
    if (ev.mode === "batch") return { ev, meta, batch: await verifyBatches(contract, provider, cfg, ev) };
    const verification = await verifyDraw({
      contract, provider, eventId: id, fromBlock: cfg.deployBlock, chainId: cfg.chainId,
    });
    // 流程圖的時間：承諾寫上鏈的時間（建立活動那個區塊）與開獎區塊的時間
    const [created] = await queryLogs(contract, contract.filters.EventCreated(id), cfg.deployBlock);
    const times = {
      commit: created ? await blockTime(provider, created.blockNumber) : null,
      draw: verification.drawBlock ? await blockTime(provider, verification.drawBlock) : null,
    };
    return { ev, meta, times, ...verification };
  }, [id]);

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="page notice">找不到此活動</div>;
  const { ev, meta } = data;
  if (data.batch) return <BatchVerify ev={ev} meta={meta} result={data.batch} refresh={refresh} loading={loading} address={address} cfg={cfg} />;
  return <LotteryVerify data={data} refresh={refresh} loading={loading} address={address} cfg={cfg} />;
}

/** 結論框：通過、失敗或還不能驗證 */
function Verdict({ tone, title, text }) {
  return (
    <div className={`verdict ${tone}`} role="status">
      {tone === "bad" ? <ShieldAlert size={30} aria-hidden /> : <ShieldCheck size={30} aria-hidden />}
      <div><b>{title}</b>{text && <p>{text}</p>}</div>
    </div>
  );
}

/** 資料來源：如實說明鏈上資料是經過 FairTicket 的伺服器轉送 */
function DataSource({ cfg }) {
  return <p className="data-source">資料來自{cfg.chainId === 31337 ? "本機測試鏈" : " ME 測試網"}，經 FairTicket 伺服器轉送；重算在你的瀏覽器裡進行。</p>;
}

// ═════════════ 抽選 ═════════════

function LotteryVerify({ data, refresh, loading, address, cfg }) {
  const { ev, meta, times } = data;
  const [showAll, setShowAll] = useState(false);
  const verified = data.status === "verified";
  const failed = ["failed", "unavailable"].includes(data.status);
  const multi = ev.zones.length > 1;
  const zoneName = (z) => zoneInfo(meta, ev, z).name;
  const mine = verified && address ? data.order.findIndex((o) => o.wallet.toLowerCase() === address.toLowerCase()) : -1;
  const result = (i) => (data.alloc[i] === NONE ? "候補" : multi ? `中籤：${zoneName(data.alloc[i])}` : "中籤");

  // 先後順序：承諾在登記截止前、開獎區塊在截止後
  const commitOk = times.commit != null && times.commit < ev.regEnd;
  const drawOk = times.draw != null && times.draw > ev.regEnd;
  const steps = [
    { title: "主辦方封存密碼", time: times.commit ? fmtTime(times.commit) : null, text: "登記截止前就寫上鏈，之後換不掉", state: times.commit ? (commitOk ? "ok" : "bad") : "wait" },
    { title: "登記截止", time: fmtTime(ev.regEnd), text: "名單從這一刻起固定", state: verified ? "ok" : "wait" },
    { title: "區塊鏈產生隨機數", time: times.draw ? fmtTime(times.draw) : null, text: "截止後才出現，沒有人能事先知道", state: times.draw ? (drawOk ? "ok" : "bad") : "wait" },
    { title: "密碼＋隨機數一起洗牌", text: verified ? "重算的名單和實際結果一樣" : "等主辦方公開密碼後才能重算", state: verified ? "ok" : failed ? "bad" : "wait" },
  ];

  return (
    <div className="page mid verify-page">
      <h1>抽選驗證</h1>
      <p className="muted">{meta?.title || `活動 #${ev.id}`}</p>
      {verified
        ? <Verdict tone="ok" title="這場抽選沒有被動手腳" text="用鏈上公開的資料重算一次，結果和實際名單完全一樣。" />
        : <Verdict tone={failed ? "bad" : ""} title={failed ? "驗證沒有通過" : "還不能驗證"} text={data.message} />}

      {mine >= 0 && (
        <div className="card my-result">
          <h2 style={{ marginBottom: 4 }}>你的結果</h2>
          <p style={{ margin: 0 }}>你排第 <b>{mine + 1}</b> 順位，<b>{result(mine)}</b>。這個順位是上面重算出來的，和鏈上紀錄一致。</p>
        </div>
      )}

      <div className="card">
        <h2>為什麼沒辦法作弊</h2>
        <FlowSteps steps={steps} label="抽選流程" />
      </div>

      {verified && (
        <>
          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat"><div className="k">登記</div><div className="v">{data.order.length}</div></div>
            <div className="stat"><div className="k">中籤</div><div className="v">{data.winners}</div></div>
            <div className="stat"><div className="k">開獎時候補</div><div className="v">{data.waitlist}</div></div>
          </div>
          <details className="card raw-data">
            <summary>完整名單（{data.order.length} 人）</summary>
            <div className="scroll-x" style={{ marginTop: 10 }}>
              <table className="table">
                <thead><tr><th>順位</th><th>錢包</th>{multi && <th>志願</th>}<th>結果</th></tr></thead>
                <tbody>
                  {(showAll ? data.order : data.order.slice(0, 20)).map(({ wallet, pref1, pref2 }, i) => (
                    <tr key={i} className={i === mine ? "is-me" : undefined}>
                      <td>{i + 1}</td><td><code>{short(wallet)}</code>{i === mine && "（你）"}</td>
                      {multi && <td>{[pref1, pref2].filter((z) => z !== NONE).map(zoneName).join("、")}</td>}
                      <td>{result(i)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.order.length > 20 && (
              <button className="btn ghost small" style={{ marginTop: 8 }} onClick={() => setShowAll((v) => !v)}>
                {showAll ? "只顯示前 20 名" : `顯示全部 ${data.order.length} 名`}
              </button>
            )}
            {data.lateJoins > 0 && <p className="hint">另有 {data.lateJoins} 人在抽選後加入候補</p>}
          </details>
          <details className="card raw-data">
            <summary>原始資料（給想自己重算的人）</summary>
            <ul className="list small" style={{ marginTop: 10 }}>
              <li>密碼的承諾值（建立活動時寫入）<br /><code>{data.seedCommit}</code></li>
              <li>公開的密碼（種子）<br /><code>{data.seed}</code></li>
              <li>開獎區塊 #{data.drawBlock} 的區塊雜湊<br /><code>{data.chainBlockHash}</code></li>
              <li>亂數 R = keccak256(種子, 區塊雜湊)<br /><code>{data.randomness}</code></li>
            </ul>
          </details>
        </>
      )}
      <RefreshButton refresh={refresh} loading={loading} />
      <DataSource cfg={cfg} />
      <TransparencyReport eventId={ev.id} />
      <p className="center small"><Link to={`/e/${ev.id}`}>← 回到活動頁</Link></p>
    </div>
  );
}

// ═════════════ 分批搶購 ═════════════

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
    const row = { batch: b.batch, n: b.orders.length, settled: done.has(b.batch), results, end: ev.regStart + (b.batch + 1) * ev.batchSecs };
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
      row.anchorTime = Number(block.timestamp);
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

function BatchVerify({ ev, meta, result, refresh, loading, address, cfg }) {
  const checked = result.filter((r) => r.settled);
  const allOk = checked.length > 0 && checked.every((r) => r.randOk && r.orderOk);
  const me = address?.toLowerCase();
  // 你的訂單：在哪一批、排第幾個、結果
  const mine = me ? result.flatMap((r) => r.results.map((o, i) => ({ r, o, i })).filter(({ o }) => o.wallet.toLowerCase() === me)) : [];
  // 流程圖用你的那一批；沒有就用最後一個有洗牌的批次
  const focus = mine.find(({ r }) => r.anchorBlock)?.r || [...checked].reverse().find((r) => r.anchorBlock) || checked[checked.length - 1];
  const anchorOk = focus?.anchorTime != null ? focus.anchorTime >= focus.end : null;
  const steps = [
    { title: `每 ${ev.batchSecs} 秒一批`, time: fmtTime(ev.regStart), text: "開賣後依下單時間分批，早一批一定先處理", state: "ok" },
    { title: focus ? `${batchName(ev, focus.batch)}結束` : "一批結束", time: focus ? fmtTime(focus.end) : null, text: "這一批的訂單從這一刻起固定", state: focus ? "ok" : "wait" },
    { title: "區塊鏈產生隨機數", time: focus?.anchorTime ? fmtTime(focus.anchorTime) : null, text: focus && !focus.anchorBlock ? "這批只有一筆訂單，不用洗牌" : "批次結束後才出現，下單時沒人知道", state: !focus ? "wait" : !focus.anchorBlock ? "ok" : anchorOk ? "ok" : "bad" },
    { title: "同一批隨機排序配位", text: allOk ? "重算的順序和實際配位一樣" : checked.length ? "有批次和重算結果不一致" : "還沒有已結算的批次", state: allOk ? "ok" : checked.length ? "bad" : "wait" },
  ];

  return (
    <div className="page mid verify-page">
      <h1>配位驗證</h1>
      <p className="muted">{meta?.title || `活動 #${ev.id}`}</p>
      {checked.length === 0
        ? <Verdict tone="" title="還不能驗證" text="還沒有已結算的批次。" />
        : allOk
          ? <Verdict tone="ok" title="這場搶購的配位沒有被動手腳" text={`用鏈上公開的資料重算 ${checked.length} 批，順序和實際配位完全一樣。`} />
          : <Verdict tone="bad" title="驗證沒有通過" text="有批次的配位順序與重算結果不一致，請回報主辦方與 FairTicket。" />}

      {mine.length > 0 && (
        <div className="card my-result">
          <h2 style={{ marginBottom: 4 }}>你的訂單</h2>
          <ul className="list" style={{ margin: 0 }}>
            {mine.map(({ r, o, i }) => (
              <li key={`${r.batch}-${i}`}><b>{batchName(ev, r.batch)}</b>（共 {r.n} 筆），你排第 <b>{i + 1}</b> 個：{zoneInfo(meta, ev, o.zone).name} {o.qty} 張，<b>{o.ok ? "已配位" : "售完退款"}</b></li>
            ))}
          </ul>
        </div>
      )}

      <div className="card">
        <h2>為什麼搶票程式沒有優勢</h2>
        <FlowSteps steps={steps} label="分批搶購流程" />
      </div>

      <details className="card raw-data">
        <summary>每一批的結果（{result.length} 批）</summary>
        {result.map((r) => (
          <div key={r.batch} style={{ marginTop: 14 }}>
            <div className="row between">
              <b>{batchName(ev, r.batch)} · {r.n} 筆訂單</b>
              {!r.settled ? <span className="badge brand">尚未結算</span> : r.randOk && r.orderOk ? <span className="badge ok">✓ 一致</span> : <span className="badge bad">✗ 不一致</span>}
            </div>
            {r.blockHash && <p className="small muted" style={{ margin: "4px 0" }}>錨定區塊 #{r.anchorBlock} · 亂數 <code>{r.randomness}</code></p>}
            {r.settled && (
              <div className="scroll-x">
                <table className="table">
                  <thead><tr><th>順序</th><th>錢包</th><th>票區</th><th>張數</th><th>結果</th></tr></thead>
                  <tbody>
                    {r.results.map((o, i) => {
                      const isMe = me && o.wallet.toLowerCase() === me;
                      return <tr key={i} className={isMe ? "is-me" : undefined}><td>{i + 1}</td><td><code>{short(o.wallet)}</code>{isMe && "（你）"}</td><td>{zoneInfo(meta, ev, o.zone).name}</td><td>{o.qty}</td><td>{o.ok ? "配位" : "售完退款"}</td></tr>;
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}
      </details>
      <details className="card raw-data">
        <summary>計算方式（給想自己重算的人）</summary>
        <ol className="small" style={{ marginTop: 10 }}>
          <li>開賣後每 {ev.batchSecs} 秒為一批，早一批的訂單一定先處理。</li>
          <li>一批結束後，第一筆結算交易會「錨定」當下的區塊；這個區塊的雜湊在下單時還不存在。</li>
          <li>亂數 = keccak256(錨定區塊雜湊, 活動編號, 批次)，用它把這一批的訂單洗牌，依序配位；剩餘張數不夠的訂單全額退款。</li>
        </ol>
      </details>
      <RefreshButton refresh={refresh} loading={loading} />
      <DataSource cfg={cfg} />
      <TransparencyReport eventId={ev.id} />
      <p className="center small"><Link to={`/e/${ev.id}`}>← 回到活動頁</Link></p>
    </div>
  );
}

/** 重新驗證：重算時畫面內容不變，所以按鈕本身要顯示「驗證中…」與「✓ 已重新驗證」 */
function RefreshButton({ refresh, loading }) {
  const [phase, setPhase] = useState(""); // "" | "asked"（已按、還沒開始讀）| "running" | "done"
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (phase === "asked" && loading) setPhase("running");
    if (phase === "running" && !loading) {
      setPhase("done");
      timer.current = setTimeout(() => setPhase(""), 2500);
    }
  }, [phase, loading]);
  const busy = phase === "asked" || phase === "running";
  return (
    <button className={`btn ghost verify-refresh${phase === "done" ? " is-copied" : ""}`} disabled={busy} aria-live="polite"
      onClick={() => { clearTimeout(timer.current); setPhase("asked"); refresh(); }}>
      {busy ? "驗證中…" : phase === "done" ? <><Check size={16} strokeWidth={3} aria-hidden />已重新驗證</> : "重新驗證"}
    </button>
  );
}
