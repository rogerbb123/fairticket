// 首頁形象動畫：一人一票（Stageshow 示意畫面，不是真的操作）
// 劇情：小安用錢包 1 登記成功（人數 219 → 220）→ 換成錢包 2 再登記 → 被擋下：同一個 ME ID 只有一次機會。
// 只播一次，停在結果畫面；海報（減少動態效果時顯示的靜態畫面）就是結果。
// 真實文字只放在故事需要的地方：活動名、錢包、ME ID 已驗證、登記人數、按鈕、結果訊息；其餘用灰條代替。
import { useState } from "react";
import { Check, ChevronDown, Loader, ShieldCheck, X } from "lucide-react";
import { Avatar, Bar, Button, Count, Popover, Roll, Stage, States, Text } from "./kit";
import Mascot from "../components/Mascot";
import "./one-id.css";

const initial = { wallet: 1, menu: false, phase: "idle", count: 219 };
const poster = { wallet: 2, menu: false, phase: "error", count: 220 };

async function script(a) {
  await a.wait(900);
  a.mark("join-1");
  await a.click({ at: "join", x: 0.5, y: 0.5 });
  await a.set({ phase: "busy" });
  await a.wait(900);
  await a.set({ phase: "done", count: 220 });
  await a.wait(1700);

  a.mark("switch");
  await a.click("wallet");
  await a.set({ menu: true });
  await a.wait(500);
  await a.click("w2");
  // 先換錢包、再關選單（選單關閉時會凍結內容，同一次更新的變化看不到）
  await a.set({ wallet: 2 });
  await a.wait(180);
  await a.set({ menu: false, phase: "idle" });
  await a.wait(900);

  a.mark("join-2");
  await a.click({ at: "join", x: 0.5, y: 0.5 });
  await a.set({ phase: "busy" });
  await a.wait(800);
  await a.set({ phase: "error" });
  await a.move({ at: "join", x: 1.7, y: 2.7 });
  await a.wait(3000);
}

const LABEL = {
  idle: "實名登記抽票 0.01 MEC",
  busy: "登記中",
  done: "已登記",
  error: "無法重複登記",
};
const ICON = {
  idle: undefined,
  busy: <Loader size={14} strokeWidth={2} className="oi-spin" />,
  done: <Check size={14} strokeWidth={2.5} />,
  error: <X size={14} strokeWidth={2.5} />,
};

// 配色、字體、圓角都接網站本身的 tokens（styles.css），首頁換主題時動畫跟著換
const LOOK = {
  "--ss-font": "var(--font-body)",
  "--ss-well": "transparent",
  "--ss-surface": "var(--surface)",
  "--ss-chrome": "var(--surface)",
  "--ss-canvas": "var(--surface-2)",
  "--ss-raised": "var(--surface-2)",
  "--ss-line": "var(--line)",
  "--ss-text": "var(--muted)",
  "--ss-text-strong": "var(--text-strong)",
  "--ss-icon": "var(--muted)",
  "--ss-success": "var(--ok)",
  "--ss-success-text": "var(--ok)",
  "--ss-danger": "var(--bad)",
  "--ss-danger-text": "var(--bad)",
  "--ss-radius-sm": "var(--r-ctl)",
  "--ss-radius-md": "var(--r-ctl)",
  "--ss-radius-lg": "var(--r-ctl)",
  "--ss-radius-window": "var(--r-tk)",
  "--ss-radius-pill": "var(--r-ctl)",
};
const MOOD = { idle: "idle", busy: "idle", done: "jump", error: "sad" };

function Scene() {
  return (
    <Stage
      width={688}
      height={360}
      compact={{ below: 560, width: 358, height: 400 }}
      initial={initial}
      poster={poster}
      script={script}
      play="once"
      theme="dark"
      accent="var(--brand)"
      tokens={LOOK}
      cursor={{ at: { wide: { x: 600, y: 300 }, compact: { x: 320, y: 350 } } }}
      className="oi"
    >
      {(s) => (
        <div className="oi-win">
          <div className="oi-page">
            <div className="oi-poster">
              <img className="oi-poster-img" src="/posters/campus.webp" alt="" />
              <div className="oi-titles">
                <Text className="oi-title">校園演唱會</Text>
                <div className="oi-meta">
                  <Bar w={86} h={6} tone={3} />
                  <Bar w={52} h={6} tone={2} />
                </div>
              </div>
              <div className="oi-account">
                <span className="oi-wallet" data-target="wallet" data-cursor="pointer" data-open={s.menu || undefined}>
                  <Avatar name="安" size={20} tone="accent" />
                  <Roll className="oi-wallet__name">{`錢包 ${s.wallet}`}</Roll>
                  <ChevronDown size={14} strokeWidth={2} className="oi-chev" />
                </span>
                <Popover show={s.menu} origin="top right" className="oi-menu">
                  {[1, 2].map((n) => (
                    <div key={n} className="oi-menu__row" data-target={`w${n}`} data-cursor="pointer">
                      <Avatar name="安" size={18} tone="accent" />
                      <Text className="oi-menu__name">{`錢包 ${n}`}</Text>
                      <span className="oi-menu__tick">{s.wallet === n && <Check size={14} strokeWidth={2.5} />}</span>
                    </div>
                  ))}
                </Popover>
              </div>
            </div>

            <div className="oi-panel">
              <span className="oi-verified">
                <ShieldCheck size={15} strokeWidth={2} />
                <Text>ME ID 已驗證</Text>
              </span>
              <span className="oi-count">
                <Count value={s.count} format={(n) => String(Math.round(n))} />
                <Text className="oi-count__unit">人已登記</Text>
              </span>
            </div>

            <div className="oi-action">
              <div className="oi-do">
              <Button variant="primary" size="large" data-target="join" data-cursor="pointer" data-phase={s.phase} className="oi-join" icon={ICON[s.phase]}>
                {LABEL[s.phase]}
              </Button>
              <div className="oi-lane" data-tone={s.phase === "error" ? "error" : s.phase === "done" ? "ok" : undefined}>
                <States
                  value={s.phase === "error" ? "error" : s.phase === "done" ? "done" : "hint"}
                  align="start"
                  states={{
                    hint: <Text wrap className="oi-msg">登記期間先後都一樣，截止後公平抽選</Text>,
                    done: <Text wrap className="oi-msg oi-msg--ok">登記完成，截止後公平抽選</Text>,
                    error: <Text wrap className="oi-msg oi-msg--error">這個 ME ID 已經登記過了，一人只有一次機會</Text>,
                  }}
                />
              </div>
              </div>
              <Mascot mood={MOOD[s.phase]} className="oi-mascot" />
            </div>

            {/* 活動說明（填充用），在舞台底部被裁掉 */}
            <div className="oi-lines">
              <Bar w={300} h={6} tone={2} />
              <Bar w={252} h={6} tone={2} />
              <Bar w={276} h={6} tone={2} />
              <Bar w={210} h={6} tone={2} />
            </div>
          </div>
        </div>
      )}
    </Stage>
  );
}

// 重播：重新掛載整個場景（kit.md「Explicit replay」）
export default function OneIdDemo() {
  const [run, setRun] = useState(0);
  return (
    <figure className="oi-figure">
      <Scene key={run} />
      <figcaption className="oi-caption">
        <span>示意動畫：換錢包再登記，一樣會被擋下。</span>
        <button type="button" className="oi-replay" onClick={() => setRun((n) => n + 1)}>重播</button>
      </figcaption>
    </figure>
  );
}
