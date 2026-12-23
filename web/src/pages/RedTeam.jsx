// 紅隊攻防牆（W3）：評審不用跑程式，點開就看得到每種黃牛手法被哪一條規則擋下，並可到第三方區塊瀏覽器核對被拒的交易。
// 資料在 data/redteam.json（從 docs/紅隊測試總表.md 精選；完整清單在專案文件）。
import data from "../data/redteam.json";
import RushRace from "../components/RushRace";
import { CountUp, useReveal } from "../lib/motion";

// 搶票起跑線的資料：有測試網實測就用實測（rush:testnet 產生），否則用本機照真實時間跑的資料
const rushFiles = import.meta.glob("../data/rush-*.json", { eager: true, import: "default" });
const rush = rushFiles["../data/rush-metestnetdemo.json"] || rushFiles["../data/rush-localhost.json"];

const RESULT = {
  blocked: ["擋下", "ok"],
  flagged: ["AI 標記", "warn"],
  limit: ["已知限制", "bad"],
};

export default function RedTeam() {
  const cards = data.stages.flatMap((s) => s.cards);
  const count = (r) => cards.filter((c) => c.result === r).length;
  const onChain = cards.filter((c) => c.tx).length;
  const wall = useReveal([], ".rt-card");
  return (
    <div className="page wide redteam" ref={wall}>
      <h1>紅隊攻防牆</h1>
      <p className="muted">我們扮成黃牛攻擊自己的系統。下面每一張卡片是一種手法：黃牛想怎麼做、結果如何、是哪一條規則擋下的。標著「鏈上證據」的，都是在 ME 測試網真的送出、被合約拒絕的交易，可以點開到區塊瀏覽器核對。</p>

      <dl className="stats rt-stats">
        <div className="stat"><dt className="k">精選手法</dt><dd className="v"><CountUp value={cards.length} intro /></dd></div>
        <div className="stat"><dt className="k">擋下</dt><dd className="v"><CountUp value={count("blocked")} intro /></dd></div>
        <div className="stat"><dt className="k">AI 標記給主辦方</dt><dd className="v"><CountUp value={count("flagged")} intro /></dd></div>
        <div className="stat"><dt className="k">擋不住（照實列出）</dt><dd className="v"><CountUp value={count("limit")} intro /></dd></div>
        <div className="stat"><dt className="k">附鏈上證據</dt><dd className="v"><CountUp value={onChain} intro /></dd></div>
      </dl>

      {data.stages.map((s, i) => (
        <section key={s.key} className="rt-stage" aria-labelledby={`rt-${s.key}`}>
          <h2 id={`rt-${s.key}`}><span className="rt-step">{i + 1}</span>{s.title}</h2>
          <p className="rt-layer">{s.layer}</p>
          <div className="rt-grid">
            {s.cards.map((c) => <AttackCard key={c.id} c={c} />)}
          </div>
          {s.key === "speed" && rush && <div id="rush"><RushRace data={rush} /></div>}
        </section>
      ))}

      <p className="hint">共 {cards.length} 張精選；完整的 60 種攻擊、結果與對應測試在專案文件 <a href="https://github.com/rogerbb123/fairticket/blob/main/docs/%E7%B4%85%E9%9A%8A%E6%B8%AC%E8%A9%A6%E7%B8%BD%E8%A1%A8.md" target="_blank" rel="noreferrer">紅隊測試總表</a>。資料更新：{data.updated}。測試網的交易是 11/24–11/25 在前一版合約上實測的，交易會永久留在鏈上。</p>
    </div>
  );
}

// 連到起跑線動畫的卡片，數字直接取自同一份搶票資料，免得卡片寫的和動畫顯示的不一致（換成測試網實測時也會跟著換）
function proofOf(c) {
  const w = c.anchor === "rush" && rush?.simulation?.winRate;
  if (!w) return c.proof;
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  return `第 1 批重新洗牌 ${rush.simulation.runs} 次：腳本中選率 ${pct(w.bot)}，同一批真人平均 ${pct(w.sim)}`;
}

function AttackCard({ c }) {
  const [label, tone] = RESULT[c.result];
  const proof = proofOf(c);
  return (
    <article className={`card rt-card ${c.result}`}>
      <div className="row between">
        <code className="rt-id">{c.id}</code>
        <span className={`badge ${tone}`} data-stamp>{label}</span>
      </div>
      <p className="rt-goal"><span className="rt-k">黃牛想</span>{c.goal}</p>
      <p className="rt-rule"><span className="rt-k">{c.result === "limit" ? "為什麼擋不住" : "怎麼擋"}</span>{c.rule}</p>
      <p className="rt-proof small">
        {c.tx ? <a href={c.tx} target="_blank" rel="noreferrer">鏈上證據：{proof} ↗</a> : <span className="muted">{proof}</span>}
        {c.anchor && rush && <> · <a href={`#${c.anchor}`}>看動畫 ↓</a></>}
      </p>
    </article>
  );
}
