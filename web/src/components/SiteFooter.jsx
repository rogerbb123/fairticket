// 粉絲端頁尾：品牌與「平台資訊」、找活動（分類）、我的票券，以及工作人員入口（主辦方後台、驗票、幕後）。
// 工作人員入口不放在主導覽，一般粉絲不會被干擾；demo 時從這裡或帳號選單進入。
import { Link } from "react-router-dom";
import { CATEGORIES } from "../lib/categories";

export default function SiteFooter() {
  return (
    <footer className="site-foot">
      <div className="wrap site-foot-grid">
        <div className="site-foot-brand">
          <b>FairTicket</b>
          <p><Link to="/about">平台資訊</Link></p>
          <p><Link to="/lab">黃牛攻擊實驗室</Link></p>
        </div>
        <nav aria-labelledby="foot-find">
          <h2 id="foot-find">找活動</h2>
          <ul className="site-foot-cats">
            <li><Link to="/events">全部活動</Link></li>
            {CATEGORIES.map((c) => <li key={c.key}><Link to={`/events?cat=${c.key}`}>{c.label}</Link></li>)}
          </ul>
        </nav>
        <nav aria-labelledby="foot-me">
          <h2 id="foot-me">我的</h2>
          <ul>
            <li><Link to="/me">我的票券</Link></li>
            <li><Link to="/check">票券查詢</Link></li>
            <li><Link to="/wallet">錢包</Link></li>
          </ul>
        </nav>
        <nav aria-labelledby="foot-staff">
          <h2 id="foot-staff">工作人員</h2>
          <ul>
            <li><Link to="/org">主辦方後台</Link></li>
            <li><Link to="/gate">驗票</Link></li>
            <li><Link to="/live">幕後看板</Link></li>
            <li><Link to="/redteam">紅隊攻防牆</Link></li>
          </ul>
        </nav>
      </div>
    </footer>
  );
}
