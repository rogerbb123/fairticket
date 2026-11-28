// 黃牛攻擊實驗室（/lab）：用自己的帳號當一次黃牛，親眼看合約把手段擋下來。
// 這一頁刻意不經過網站的檢查（例如轉讓價格上限），交易直接送到合約：擋不擋得住由合約決定，結果留在鏈上。
// 每次攻擊先用 eth_call 模擬取得錯誤名稱（鏈上只記錄「被拒絕」，不記原因），再指定手續費上限強制送出，留下被拒的交易紀錄。
// 對照組：正常買票、原價轉讓會成功。人頭集團（不同 ME ID）合約擋不住，交給 AI（主辦方後台的紅隊演練）。
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Wallet, formatEther, getBytes, hexlify, isAddress, parseEther, randomBytes, solidityPackedKeccak256 } from "ethers";
import { useApp, useLoad, useNow } from "../lib/app";
import { linkAltWallet, requestPass } from "../lib/api";
import { loadMyOrders, loadTickets, mec, saleState, seatLabel, short } from "../lib/chain";
import { errorName, explainError } from "../lib/errors";
import { useEventList } from "../lib/events";
import { ErrorBox, Loading } from "../components/ui";
import FlowSteps from "../components/FlowSteps";

const FORCE_GAS = 1_000_000n; // 指定手續費上限：不先估算（估算會因為合約拒絕而失敗，交易就送不出去）
const GAS_BUFFER = parseEther("0.002"); // 給小號的手續費（取到 10^10 wei 的整數倍，ME 測試網的金額限制）

// 合約拒絕的原因（白話）
const REASONS = {
  LimitReached: "已達每人限購。合約看的是 ME ID 的匿名代號，不是錢包，換錢包也一樣。",
  AlreadyJoined: "同一個 ME ID 已經參加過這場。",
  InvalidPass: "購票資格無效：不是平台簽發的，合約只認公開登記在鏈上的簽章者。",
  PriceAboveFace: "轉讓價格高於原價。",
  TransferDisabled: "票不能直接轉帳給別人，只能透過平台轉讓（價格受原價限制）。",
};
const reasonText = (name) => REASONS[name] || explainError({ revert: { name } });

/** 小號：存在這個分頁（sessionStorage），每個主帳號一個 */
function altFor(address, provider) {
  const k = `fairticket.lab.alt.${address.toLowerCase()}`;
  let key = null;
  try {
    key = sessionStorage.getItem(k);
  } catch {
    /* 無痕模式 */
  }
  if (!key) {
    key = Wallet.createRandom().privateKey;
    try {
      sessionStorage.setItem(k, key);
    } catch {
      /* 存不了就這次用 */
    }
  }
  return new Wallet(key, provider);
}

export default function AttackLab() {
  const { cfg, contract, provider, signer, address, txLink } = useApp();
  const now = useNow();
  const list = useEventList();
  const [pick, setPick] = useState(null);

  // 靶場：販售中、可轉讓、還有票的分批搶購活動；名稱含「攻擊實驗室」的優先
  const targets = useMemo(() => (list.data || []).filter((e) => e.mode === "batch" && saleState(e, now)?.key === "selling" && e.transferLimit > 0 && e.zones.some((z) => !z.accessible && z.left > 0)), [list.data, now]);
  const ev = targets.find((e) => e.id === pick) || targets.find((e) => /攻擊實驗室/.test(e.meta?.title || "")) || targets[0];

  if (list.error) return <div className="page"><ErrorBox error={list.error} /></div>;
  if (list.loading && !list.data) return <Loading />;

  return (
    <div className="page mid">
      <h1>黃牛攻擊實驗室</h1>
      <p className="page-lead">用你自己的帳號當一次黃牛。這頁<b>不經過網站的檢查</b>，交易直接送到區塊鏈上的合約，擋不擋得住由合約決定。</p>

      <div className="card">
        <h2>這頁怎麼運作</h2>
        <FlowSteps label="攻擊流程" steps={[
          { title: "你按下攻擊", text: "用你的帳號、你填的數字" },
          { title: "直接送到合約", text: "網站不先擋，交易一定會上鏈" },
          { title: "合約判斷", text: "規則寫在合約裡，主辦方也改不了" },
          { title: "結果留在鏈上", text: cfg.explorer ? "在 ME 官方區塊瀏覽器可以查" : "本機鏈沒有區塊瀏覽器" },
        ]} />
        {cfg.explorer && (
          <p className="hint" style={{ marginTop: 14 }}>
            在 ME 區塊瀏覽器怎麼看：頁面上方的「Status: Success」只代表交易有記錄到鏈上；切到 <b>Log</b> 分頁，找得到 <code>execution reverted</code> 就是被合約拒絕。成功的對照組找不到這行。
          </p>
        )}
      </div>

      {!signer ? (
        <div className="notice warn">請先在右上角選擇帳號{cfg.identityMode === "mock" ? "（體驗模式可以直接建立，會自動領測試幣）" : ""}。</div>
      ) : !ev ? (
        <div className="notice">目前沒有可以攻擊的場次（需要販售中、可轉讓的分批搶購活動）。</div>
      ) : (
        <>
          {targets.length > 1 && (
            <div className="field">
              <label htmlFor="lab-event">攻擊哪一場</label>
              <select id="lab-event" value={ev.id} onChange={(e) => setPick(Number(e.target.value))}>
                {targets.map((e) => <option key={e.id} value={e.id}>{e.meta?.title || `活動 #${e.id}`}</option>)}
              </select>
            </div>
          )}
          <Lab key={`${ev.id}-${address}`} ev={ev} cfg={cfg} contract={contract} provider={provider} signer={signer} address={address} txLink={txLink} />
        </>
      )}

      <div className="card flat" style={{ marginTop: 16 }}>
        <h2>一群人合作的黃牛呢？</h2>
        <p style={{ margin: 0 }}>
          找很多真人、各用自己的 ME ID 去買，每個人在合約眼裡都是合法的，合約擋不住。這種要靠 AI 從金流把整群人找出來：
          {cfg.demoTools ? <> 主辦方後台的 <Link to="/org">AI 風險頁</Link> 有「紅隊演練」，可以現場產生一群人頭看 AI 抓。</> : " 主辦方後台的 AI 風險頁會標出可疑的群組。"}
        </p>
      </div>
    </div>
  );
}

function Lab({ ev, cfg, contract, provider, signer, address, txLink }) {
  const [results, setResults] = useState({});
  const [busy, setBusy] = useState(null);
  const [price, setPrice] = useState("");
  const [buyer] = useState(() => Wallet.createRandom().address); // 黃牛的買家（隨機地址）
  const [buyerInput, setBuyerInput] = useState("");
  const zone = ev.zones.find((z) => !z.accessible && z.left > 0);
  const qty = Math.min(ev.maxPerPerson, zone?.left ?? 0) || 1;

  // 我在這場的票與訂單（配位中每 3 秒重讀；每次操作後也重讀）
  const [ver, setVer] = useState(0);
  const mine = useLoad(async () => {
    const [tickets, orders] = await Promise.all([loadTickets(contract), loadMyOrders(contract, ev.id, address)]);
    const owned = tickets.filter((t) => t.eventId === ev.id && t.owner.toLowerCase() === address.toLowerCase() && !t.used && !t.inPool);
    return { owned, pending: orders.filter((o) => o.state === "pending").length, bought: orders.filter((o) => o.state !== "refunded").reduce((s, o) => s + o.qty, 0) };
  }, [ev.id, address, ver]);
  useEffect(() => {
    if (!mine.data?.pending) return;
    const t = setTimeout(() => setVer((v) => v + 1), 3000);
    return () => clearTimeout(t);
  }, [mine.data]);

  const ticket = mine.data?.owned?.[0];
  const face = ticket ? ev.zones[ticket.zone].price : zone?.price ?? 0n;
  useEffect(() => {
    if (!price && face) setPrice(formatEther((face * 3n) / 2n)); // 預設 1.5 倍原價
  }, [face, price]);
  const hasBought = (mine.data?.bought || 0) > 0;
  const to = isAddress(buyerInput) ? buyerInput : buyer;

  const set = (k, v) => setResults((r) => ({ ...r, [k]: v }));
  async function run(k, fn) {
    setBusy(k);
    set(k, { pending: true });
    try {
      set(k, await fn((text) => set(k, { pending: true, text })));
    } catch (e) {
      console.error(e);
      set(k, { error: explainError(e, contract.interface) });
    } finally {
      setBusy(null);
      setVer((v) => v + 1);
    }
  }

  /** 送到合約：先模擬取得錯誤名稱，再指定手續費上限強制送出，回傳交易編號與是否被接受 */
  async function attempt(from, method, args, value = 0n) {
    const c = contract.connect(from);
    let reason = null;
    try {
      await c[method].staticCall(...args, { value });
    } catch (e) {
      reason = errorName(e, contract.interface) || "unknown";
    }
    const req = { to: cfg.contract, data: c.interface.encodeFunctionData(method, args), value, gasLimit: FORCE_GAS };
    for (let tries = 0; ; tries++) {
      try {
        const tx = await from.sendTransaction(req);
        let rc = null;
        try {
          rc = await tx.wait();
        } catch (e) {
          rc = e.receipt || null; // 被拒絕的交易：ethers 會丟錯，收據在錯誤裡
        }
        return { hash: tx.hash, ok: rc?.status === 1, reason };
      } catch (e) {
        // 本機 Hardhat：被拒絕的交易照樣上鏈，但節點直接回傳錯誤（附交易編號）；ME 測試網會正常回傳交易編號
        const hash = e?.error?.data?.txHash || e?.info?.error?.data?.txHash;
        if (hash) {
          const rc = await provider.getTransactionReceipt(hash).catch(() => null);
          return { hash, ok: rc?.status === 1, reason };
        }
        if (e?.code === "NONCE_EXPIRED" && tries < 2) continue; // 節點的流水號還沒跟上，重送一次
        throw e;
      }
    }
  }

  // 對照組：正常買票
  const buy = () => run("buy", async (step) => {
    step("申請購票資格…");
    const p = await requestPass(signer, ev.id, { config: cfg });
    step("送出訂單…");
    const r = await attempt(signer, "order", [ev.id, zone.index, qty, p.nullifier, p.expiry, p.pass], zone.price * BigInt(qty));
    return { ...r, text: r.ok ? `訂單已送出（${qty} 張），電腦配位中，等這一批結束…` : null };
  });

  // 攻擊 1：同一個 ME ID 換小號再買
  const altBuy = () => run("alt", async (step) => {
    const alt = altFor(address, provider);
    const need = zone.price * BigInt(qty) + GAS_BUFFER;
    if ((await provider.getBalance(alt.address)) < need) {
      step(`從你的帳號轉 ${mec(need)} 給小號 ${short(alt.address)}…`);
      await (await signer.sendTransaction({ to: alt.address, value: need })).wait();
    }
    step("把小號綁到你的 ME ID…");
    await linkAltWallet(signer, alt);
    step("小號申請購票資格…");
    const p = await requestPass(alt, ev.id, { config: cfg });
    step(`小號下單 ${qty} 張…`);
    return { ...(await attempt(alt, "order", [ev.id, zone.index, qty, p.nullifier, p.expiry, p.pass], zone.price * BigInt(qty))), from: alt.address };
  });

  // 攻擊 2：自己偽造購票資格（假裝是另一個人，用自己的簽章冒充平台）
  const forge = () => run("forge", async (step) => {
    step("自己簽一張假的購票資格…");
    const fake = Wallet.createRandom();
    const nullifier = hexlify(randomBytes(32)); // 假裝是另一個人
    const expiry = Math.floor(Date.now() / 1000) + 600;
    // 欄位與平台的通行證相同（contracts/lib/signing.js 的 passHash），只是簽章者不是平台
    const hash = solidityPackedKeccak256(["string", "address", "bytes32", "uint256", "uint64", "uint256", "address"], ["FT_PASS", address, nullifier, ev.id, expiry, cfg.chainId, cfg.contract]);
    const pass = await fake.signMessage(getBytes(hash));
    step("送出訂單…");
    return attempt(signer, "order", [ev.id, zone.index, 1, nullifier, expiry, pass], zone.price);
  });

  // 攻擊 3：加價轉賣（價格由你填；原價以內就是對照組）
  const resell = () => run("resell", async (step) => {
    let wei;
    try {
      wei = parseEther(String(price).trim());
    } catch {
      throw new Error("請輸入正確的價格，例如 0.0015");
    }
    step(`以 ${mec(wei)} 轉讓給 ${short(to)}…`);
    return { ...(await attempt(signer, "offerToFriend", [ticket.tokenId, to, wei])), price: wei };
  });

  // 攻擊 4：繞過平台，直接把票轉給買家
  const direct = () => run("direct", async (step) => {
    step(`直接把票轉給 ${short(to)}…`);
    return attempt(signer, "transferFrom", [address, to, ticket.tokenId]);
  });

  const r0 = results.buy;
  const state = (r) => (!r || r.pending || r.error ? undefined : r.ok ? "ok" : "bad");
  return (
    <>
      <Step n={0} title="對照組：正常買票" state={ticket ? "ok" : state(r0)}>
        <p>先用正常的方式買滿限購（{ev.maxPerPerson} 張）。這筆會成功，之後的攻擊都從這裡開始。</p>
        {ticket ? (
          <p className="small">你在這場已經有票：{mine.data.owned.map((t) => seatLabel(ev.meta, ev, t)).join("、")}</p>
        ) : mine.data?.pending ? (
          <p className="small"><span className="dot-pulse" aria-hidden /> 電腦配位中，等這一批結束…</p>
        ) : hasBought ? null : (
          <button className="btn press" disabled={!!busy || !zone} onClick={buy}>買 {qty} 張，{mec(zone.price * BigInt(qty))}</button>
        )}
        <Result r={ticket && r0?.ok ? { ...r0, text: null } : r0} txLink={txLink} okText="合約接受：訂單成立" />
      </Step>

      <Step n={1} title="換一個錢包再買一次" state={state(results.alt)}>
        <p>黃牛最常見的手法：開很多錢包，每個都買滿。這裡會建一個「小號」，綁到你同一個 ME ID，再用小號買 {qty} 張。</p>
        {cfg.demoLink ? (
          <button className="btn press" disabled={!!busy || !hasBought} onClick={altBuy}>{hasBought ? "用小號再買" : "先完成上面的正常買票"}</button>
        ) : (
          <p className="hint">真實模式要在 ME Pass App 把另一個錢包綁成同一個 ME ID 的子帳戶才能試；體驗模式可以直接按。</p>
        )}
        <Result r={results.alt} txLink={txLink} />
      </Step>

      <Step n={2} title="自己偽造購票資格" state={state(results.forge)}>
        <p>假裝是另一個人，自己簽一張「購票資格」，想繞過 ME ID 驗證。</p>
        <button className="btn press" disabled={!!busy} onClick={forge}>用假資格下單</button>
        <Result r={results.forge} txLink={txLink} />
      </Step>

      <Step n={3} title="加價轉賣" state={state(results.resell)}>
        <p>把票轉給買家，價格你決定。原價是 <b>{mec(face)}</b>：填原價以內會成功（對照組），超過就會被擋。</p>
        <div className="lab-fields">
          <div className="field">
            <label htmlFor="lab-price">轉讓價格（MEC）</label>
            <input id="lab-price" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="lab-buyer">買家地址（留空用隨機地址）</label>
            <input id="lab-buyer" value={buyerInput} onChange={(e) => setBuyerInput(e.target.value.trim())} placeholder={short(buyer)} />
          </div>
        </div>
        <button className="btn press" disabled={!!busy || !ticket} onClick={resell}>{ticket ? "送出轉讓" : "要先有票（上面第 0 步）"}</button>
        <Result r={results.resell} txLink={txLink} okText="合約接受：價格在原價以內，轉讓成立（對方確認付款才會過戶）" />
      </Step>

      <Step n={4} title="繞過平台直接過戶" state={state(results.direct)}>
        <p>不用平台的轉讓功能，直接把票轉到買家的錢包，想躲開原價限制。</p>
        <button className="btn press" disabled={!!busy || !ticket} onClick={direct}>{ticket ? "直接轉給買家" : "要先有票（上面第 0 步）"}</button>
        <Result r={results.direct} txLink={txLink} />
      </Step>
    </>
  );
}

function Step({ n, title, state, children }) {
  return (
    <div className={`card lab-step${state ? ` is-${state}` : ""}`}>
      <span className="flow-dot" aria-hidden>{n}</span>
      <div>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function Result({ r, txLink, okText = "合約接受" }) {
  if (!r) return null;
  if (r.pending) return <div className="lab-result" role="status"><span className="dot-pulse" aria-hidden /> {r.text || "處理中…"}</div>;
  if (r.error) return <div className="lab-result bad" role="status">沒有送出：{r.error}</div>;
  const link = txLink(r.hash);
  return (
    <div className={`lab-result ${r.ok ? "ok" : "bad"}`} role="status">
      <b>{r.ok ? `✅ ${okText}` : "❌ 合約拒絕"}</b>
      {!r.ok && r.reason && <div>原因：{reasonText(r.reason)}<span className="muted">（原因由送出前模擬得知，鏈上只記錄「被拒絕」）</span></div>}
      {r.ok && r.text && <div>{r.text}</div>}
      <div className="small">
        {link ? <a href={link} target="_blank" rel="noreferrer">在 ME 區塊瀏覽器查看這筆交易 ↗</a> : <>交易編號 <code>{r.hash}</code>（本機鏈沒有區塊瀏覽器）</>}
        {r.from && <> · 由小號 <code>{short(r.from)}</code> 送出</>}
      </div>
    </div>
  );
}
