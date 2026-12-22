// 幕後直播：證明系統真的在跑——服務狀態、最新區塊，以及合約即時發出的鏈上事件（每筆附區塊瀏覽器連結）
import { Link } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../lib/app";
import { getAiHealth, getEventMeta, getHealth } from "../lib/api";
import { short } from "../lib/chain";
import { explorerAddressUrl } from "../lib/explorer";
import { MoneyFlow } from "../components/Motion";
import { CountUp } from "../lib/motion";

// 資金流向：付款進合約（in）、退款回粉絲（back）、提領出合約（out）
const FLOW = {
  Registered: "in", Ordered: "in", QueueJoined: "in", TicketTransferred: "in",
  Refunded: "back", OrderRefunded: "back", QueueLeft: "back", TicketReturned: "back",
  Withdrawn: "out",
};
const SOLD = new Set(["TicketClaimed", "OrderFilled", "TicketMatched"]);

const LABEL = {
  EventCreated: ["建立活動", "brand"],
  Registered: ["登記抽選", "brand"],
  RegistrationClosed: ["登記截止", "warn"],
  SeedRevealed: ["公開種子", "warn"],
  DrawProgress: ["開獎進行中", "warn"],
  DrawCompleted: ["開獎完成", "ok"],
  TicketClaimed: ["領取票券", "ok"],
  QueueJoined: ["加入候補", ""],
  QueueLeft: ["離開候補", ""],
  TicketMatched: ["候補配到票", "ok"],
  TicketReleased: ["釋出票券", ""],
  TicketReclaimed: ["取回票券", ""],
  FriendOfferCreated: ["發出轉讓邀請", ""],
  FriendOfferCancelled: ["取消轉讓邀請", ""],
  TicketTransferred: ["指定轉讓成交", "ok"],
  CheckedIn: ["入場驗票", "ok"],
  TicketRevoked: ["主辦方取消票券", "bad"],
  TicketReturned: ["退票", ""],
  Ordered: ["搶購下單", "brand"],
  BatchAnchored: ["搶購批次封存", "warn"],
  BatchRandomness: ["批次洗牌亂數", "warn"],
  BatchSettled: ["批次結算", "ok"],
  OrderFilled: ["搶購配位成功", "ok"],
  OrderRefunded: ["搶購未中，自動退款", ""],
  RefundWindowOpened: ["開放退票期", "warn"],
  EventCancelled: ["活動取消", "bad"],
  Refunded: ["退款入帳", ""],
  Withdrawn: ["提領", ""],
  ActionRelayed: ["平台代付手續費", ""],
  GateUpdated: ["授權驗票人員", ""],
  EventParamsUpdated: ["修改票區設定", ""],
};
const WINDOW = 3000; // 從部署起整段查不到時（節點拒絕、沒有快取），改成只往回看的區塊數
const MAX_ROWS = 60;

export default function Live() {
  const { cfg, provider, contract, txLink } = useApp();
  const [rows, setRows] = useState([]);
  const [health, setHealth] = useState({});
  const [paused, setPaused] = useState(false);
  const [tally, setTally] = useState({ in: 0, sold: 0, back: 0, out: 0 });
  const [pulses, setPulses] = useState([]);
  const last = useRef(null);
  const seen = useRef(new Set());
  const [since, setSince] = useState("deploy"); // 數字從哪裡開始算："deploy" 部署以來，或只看最近 WINDOW 塊
  const [titles, setTitles] = useState({});

  useEffect(() => {
    if (!provider || !contract || paused) return;
    let alive = true;
    async function poll() {
      try {
        const latest = await provider.getBlockNumber();
        const from = last.current == null ? cfg.deployBlock || 0 : last.current + 1;
        if (from <= latest) {
          // 第一次從部署開始整段查（身分驗證服務的鏈上紀錄快取會回答），放一陣子沒人操作也不會整頁是 0；被拒絕才只看最近 WINDOW 塊
          let logs;
          try {
            logs = await provider.getLogs({ address: cfg.contract, fromBlock: from, toBlock: latest });
          } catch (e) {
            if (last.current != null) throw e;
            logs = await provider.getLogs({ address: cfg.contract, fromBlock: Math.max(from, latest - WINDOW), toBlock: latest });
            if (alive) setSince("window");
          }
          const fresh = [];
          for (const l of logs) {
            const id = `${l.transactionHash}:${l.index}`;
            if (seen.current.has(id)) continue;
            let ev;
            try {
              ev = contract.interface.parseLog(l);
            } catch {
              continue;
            }
            if (!ev || !LABEL[ev.name]) continue;
            const a = ev.args;
            fresh.push({
              id, name: ev.name, block: l.blockNumber, tx: l.transactionHash, isNew: last.current != null,
              eventId: a.eventId != null ? Number(a.eventId) : null,
              tokenId: a.tokenId != null ? Number(a.tokenId) : null,
              who: a.wallet || a.buyer || a.to || a.organizer || a.signer || a.gate || null,
            });
          }
          // 這一輪已被取消（React 開發模式會把 effect 跑兩次）就不要標記已讀，否則下一輪會把事件當成看過而漏掉
          if (!alive) return;
          for (const l of logs) seen.current.add(`${l.transactionHash}:${l.index}`);
          const add = { in: 0, sold: 0, back: 0, out: 0 };
          const flows = [];
          for (const f of fresh) {
            if (FLOW[f.name]) { add[FLOW[f.name]] += 1; if (f.isNew) flows.push({ id: f.id, kind: FLOW[f.name] }); }
            if (SOLD.has(f.name)) add.sold += 1;
          }
          if (fresh.length) setTally((t) => ({ in: t.in + add.in, sold: t.sold + add.sold, back: t.back + add.back, out: t.out + add.out }));
          if (flows.length) setPulses((p) => [...p, ...flows].slice(-40));
          const newestFirst = fresh.reverse(); // 在更新函式外反轉：開發模式下更新函式會被呼叫兩次
          if (newestFirst.length) setRows((r) => [...newestFirst, ...r].slice(0, MAX_ROWS));
          // 事件列顯示活動名稱，不只「活動 #4」
          const ids = [...new Set(newestFirst.map((f) => f.eventId).filter((x) => x != null))];
          ids.forEach((eid) => getEventMeta(eid).then((m) => m?.title && alive && setTitles((t) => (t[eid] ? t : { ...t, [eid]: m.title }))).catch(() => {}));
          last.current = latest;
        }
      } catch {
        /* 下一輪再試 */
      }
      const [p, ai] = await Promise.allSettled([getHealth(), getAiHealth()]);
      if (alive) setHealth({ pass: p.status === "fulfilled" ? p.value : null, ai: ai.status === "fulfilled" ? ai.value : null, at: Date.now() });
    }
    poll();
    const t = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [provider, contract, cfg, paused]);

  const p = health.pass, ai = health.ai;
  const contractLink = explorerAddressUrl(cfg?.explorer, cfg?.contract, { contract: true });
  return (
    <div className="page wide">
      <h1>幕後直播</h1>
      <p className="muted small">這一頁直接讀區塊鏈：任何人在網站上的登記、開獎、轉讓、驗票，幾秒內都會出現在下面{cfg?.explorer ? "，每一筆都能點開到 ME 官方區塊瀏覽器核對" : ""}。畫面不是預錄的。</p>
      <p className="small"><Link to="/lab">到黃牛攻擊實驗室發動攻擊</Link>，被擋下的交易也會留在鏈上。</p>

      <section className="live-board" aria-label="鏈上即時數字">
        <dl className="live-nums">
          <div><dt>付款進合約</dt><dd><CountUp value={tally.in} /></dd></div>
          <div><dt>售出與領票</dt><dd><CountUp value={tally.sold} /></dd></div>
          <div><dt>退款</dt><dd><CountUp value={tally.back} /></dd></div>
          <div><dt>最新區塊</dt><dd>{p ? <CountUp value={Number(p.latestBlock)} format={(n) => `#${n}`} /> : "連線中"}</dd></div>
        </dl>
        <MoneyFlow pulses={pulses} labels={{ contract: "代管", org: "結算與提領" }} />
        <p className="hint">{since === "deploy" ? "從這次部署開始累計" : `從最近 ${WINDOW} 個區塊開始算`}；光點是新發生的付款、退款與提領，每一顆對應下面一筆鏈上事件。</p>
      </section>

      <div className="stats" style={{ marginBottom: 12 }}>
        <div className="stat">
          <div className="k"><i className={`live-dot ${p ? "ok" : "bad"}`} />區塊鏈</div>
          <div className="v">{p ? `#${p.latestBlock}` : "連線中"}</div>
          <div className="small muted">{p ? (p.chainId === 31337 ? "本機鏈" : `ME 測試網（${p.chainId}）`) : "連線中"}</div>
        </div>
        <div className="stat">
          <div className="k"><i className={`live-dot ${p ? "ok" : "bad"}`} />身分驗證服務</div>
          <div className="v small-v">{p ? (p.identityMode === "mock" ? "模擬身分" : "ME ID") : "連線中"}</div>
          <div className="small muted">{p ? (p.store === "supabase" ? "活動資訊存在雲端資料庫" : "活動資訊存在記憶體") : ""}</div>
        </div>
        <div className="stat">
          <div className="k"><i className={`live-dot ${ai ? "ok" : "bad"}`} />AI 服務</div>
          <div className="v small-v">{ai ? (ai.llm ? "AI 中文說明" : "規則說明") : "連線中"}</div>
          <div className="small muted">{ai?.chainSync ? `已索引 ${ai.chainSync.events} 個事件、${ai.chainSync.fundings} 筆轉帳` : ai ? "運作中" : ""}</div>
        </div>
        <div className="stat">
          <div className="k">合約</div>
          <div className="v small-v"><code>{short(cfg?.contract)}</code></div>
          <div className="small">{contractLink ? <a href={contractLink} target="_blank" rel="noreferrer">在區塊瀏覽器查看</a> : <span className="muted">本機鏈沒有瀏覽器</span>}</div>
        </div>
      </div>

      {p?.platformLow && <div className="notice warn" style={{ marginBottom: 12 }}>平台錢包餘額偏低：手續費代付與測試幣發放暫停，操作改由自己的錢包送出。分批搶購的自動結算不受影響。</div>}
      <div className="card">
        <div className="row between">
          <h2 style={{ margin: 0 }}>鏈上事件 <span className="muted small">（每 3 秒更新）</span></h2>
          <button type="button" className="btn small ghost" onClick={() => setPaused((x) => !x)}>{paused ? "繼續" : "暫停"}</button>
        </div>
        {rows.length === 0 ? (
          <p className="muted small">{since === "deploy" ? "這次部署還沒有事件" : `最近 ${WINDOW} 個區塊內還沒有事件`}。到網站上買一張票，幾秒後這裡就會亮起來。</p>
        ) : (
          <ul className="live-feed">
            {rows.map((r) => {
              const [label, tone] = LABEL[r.name];
              const link = txLink(r.tx);
              return (
                <li key={r.id} className={r.isNew ? "new" : ""}>
                  <span className={`badge ${tone}`}>{label}</span>
                  <span className="live-what">
                    {r.eventId != null && <span>{titles[r.eventId] || `活動 #${r.eventId}`}</span>}
                    {r.tokenId != null && r.tokenId > 0 && <span>票 #{r.tokenId}</span>}
                    {r.who && <span className="muted">{short(r.who)}</span>}
                  </span>
                  <span className="live-block muted">#{r.block}</span>
                  {link ? <a href={link} target="_blank" rel="noreferrer" className="live-tx">{r.tx.slice(0, 10)}…</a> : <code className="live-tx muted">{r.tx.slice(0, 10)}…</code>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="card">
        <h2>這次部署</h2>
        <ul className="list small">
          {[["主合約", cfg?.contract], ["售票模組", cfg?.modules?.sales], ["代付與查詢模組", cfg?.modules?.relay]].map(([name, addr]) => (
            <li key={name} className="row between">
              <span>{name}</span>
              {!addr ? <span className="muted">未部署</span>
                : cfg?.explorer ? <a href={explorerAddressUrl(cfg.explorer, addr, { contract: true })} target="_blank" rel="noreferrer"><code>{addr}</code></a>
                : <code>{addr}</code>}
            </li>
          ))}
          <li className="row between"><span>部署代號</span><code>{cfg?.deploymentId || "無"}</code></li>
        </ul>
        <p className="hint">三個合約共用主合約的資料；粉絲與主辦方只會和主合約互動。</p>
      </div>

    </div>
  );
}
