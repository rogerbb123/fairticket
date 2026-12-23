// 流程圖：一列步驟（電腦版橫排、手機直排），步驟之間用線連起來；每步可標時間、說明與核對結果。
// 驗證頁（為什麼沒辦法作弊）與黃牛攻擊實驗室共用。
import { Check, X } from "lucide-react";

/**
 * @param steps [{ title, time?, text?, state?: "ok" | "bad" | "wait" }]
 *   state：ok＝已用鏈上資料核對、bad＝核對不符、wait＝還沒發生；不給就不顯示記號
 */
export default function FlowSteps({ steps, label }) {
  return (
    <ol className="flow" aria-label={label}>
      {steps.map((s, i) => (
        <li key={i} className={`flow-step${s.state ? ` is-${s.state}` : ""}`} style={{ "--i": i }}>
          <span className="flow-dot" aria-hidden>
            {s.state === "ok" ? <Check size={16} strokeWidth={3} /> : s.state === "bad" ? <X size={16} strokeWidth={3} /> : i + 1}
          </span>
          <div className="flow-body">
            <b className="flow-title">{s.title}</b>
            {s.time && <span className="flow-time">{s.time}</span>}
            {s.text && <span className="flow-text">{s.text}</span>}
            {s.state === "ok" && <span className="sr-only">（已核對）</span>}
            {s.state === "bad" && <span className="sr-only">（核對不符）</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}
