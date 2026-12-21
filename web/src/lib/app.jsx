import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { BrowserProvider, Contract, FetchRequest, HDNodeWallet, JsonRpcProvider, Network, Wallet, isAddress } from "ethers";
import { getConfig, getHealth, relayAction, requestFaucet } from "./api";
import { actionJson, makeAction, signAction } from "./relay";
import { PASS_URL } from "./config";
import { explainError, explainTransactionError } from "./errors";
import { explorerTxUrl } from "./explorer";

/**
 * 讓瀏覽器錢包（MetaMask、ME Pass 內建瀏覽器等）切到這個網站用的鏈；錢包還沒有這條鏈就新增。
 * 新增時的 RPC 用身分驗證服務的 HTTPS 轉發（ME 測試網節點只有 http，錢包在 https 網頁下可能拒絕）。
 */
async function ensureWalletChain(eth, cfg) {
  const want = `0x${Number(cfg.chainId).toString(16)}`;
  const now = await eth.request({ method: "eth_chainId" }).catch(() => null);
  if (now && now.toLowerCase() === want) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    const code = e?.code ?? e?.data?.originalError?.code;
    if (code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || "")) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: want,
        chainName: cfg.chainId === 400 ? "ME Network 測試網" : `Chain ${cfg.chainId}`,
        nativeCurrency: { name: "MEC", symbol: "MEC", decimals: 18 },
        rpcUrls: [`${PASS_URL}/v1/rpc`],
        ...(cfg.explorer ? { blockExplorerUrls: [cfg.explorer] } : {}),
      }],
    });
  }
}

// Hardhat 公開的測試助記詞：只用在本機鏈（chainId 31337）
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const AppCtx = createContext(null);
const STORAGE_KEY = "fairticket.account";

// 選的帳號記在 localStorage：開新分頁（例如從區塊瀏覽器點回來）不用重選；匯入的私鑰只放 sessionStorage，關分頁即清除
function readSaved() {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE_KEY) || localStorage.getItem(STORAGE_KEY) || "null");
  } catch {
    return null;
  }
}
// 體驗錢包：體驗模式下在瀏覽器產生的臨時錢包（只有測試幣），存在這台裝置，下次回來票還在
const BURNER_KEY = "fairticket.burners";
export function loadBurners() {
  try {
    return JSON.parse(localStorage.getItem(BURNER_KEY) || "[]");
  } catch {
    return [];
  }
}
export function addBurner(name) {
  const w = Wallet.createRandom();
  const list = [...loadBurners(), { id: w.address.toLowerCase(), name, key: w.privateKey }];
  try {
    localStorage.setItem(BURNER_KEY, JSON.stringify(list));
  } catch {
    /* 無痕模式：只在這次使用 */
  }
  return { id: w.address.toLowerCase(), key: w.privateKey };
}

function save(v) {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    if (v) (v.kind === "key" ? sessionStorage : localStorage).setItem(STORAGE_KEY, JSON.stringify(v));
  } catch {
    /* 無痕模式 */
  }
}

export function AppProvider({ children }) {
  const [cfg, setCfg] = useState(null);
  const [bootError, setBootError] = useState(null);
  const [account, setAccount] = useState(readSaved());
  const [signer, setSigner] = useState(null);
  const [address, setAddress] = useState(null);
  const [offset, setOffset] = useState(0);
  const [tick, setTick] = useState(0);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);

  // 載入執行時設定
  useEffect(() => {
    getConfig()
      .then((config) => {
        if (!Number.isSafeInteger(Number(config.chainId)) || !isAddress(config.contract || "") || !Array.isArray(config.abi)) throw new Error("服務設定不完整");
        setCfg(config);
      })
      .catch((e) => { console.error(e); setBootError("暫時連不上 FairTicket 服務，請稍後重新整理"); });
  }, []);

  const provider = useMemo(() => {
    if (!cfg) return null;
    const req = new FetchRequest(`${PASS_URL}/v1/rpc`);
    req.timeout = 20000;
    req.setThrottleParams({ maxAttempts: 5 });
    // 身分驗證服務限流（429）時 ethers 會自動退避重試；記下時間，讓「載入中」改說明正在重試，不像當掉
    req.retryFunc = async () => { rateLimitedAt = Date.now(); window.dispatchEvent(new Event("ft-rate-limited")); return true; };
    // cacheTimeout -1：連續送兩筆交易（例如上傳種子後立刻排序）時不沿用 250 毫秒內的舊結果，避免拿到同一個交易序號
    return new JsonRpcProvider(req, Network.from(cfg.chainId), { staticNetwork: true, batchMaxCount: 1, pollingInterval: 2000, cacheTimeout: -1 });
  }, [cfg]);

  const contract = useMemo(() => (cfg && provider ? new Contract(cfg.contract, cfg.abi, provider) : null), [cfg, provider]);
  const isLocal = cfg?.chainId === 31337;

  // 鏈上時間（本機鏈會被快轉，必須以鏈上時間為準）
  const syncTime = useCallback(async () => {
    try {
      const h = await getHealth();
      setOffset(h.chainTime - Date.now() / 1000);
    } catch {
      /* 保持上次的值 */
    }
  }, []);
  useEffect(() => {
    if (!cfg) return;
    syncTime();
    const t = setInterval(syncTime, 15000);
    return () => clearInterval(t);
  }, [cfg, syncTime]);
  const chainNow = useCallback(() => Math.floor(Date.now() / 1000 + offset), [offset]);

  // 建立簽章者
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!cfg || !provider || !account) {
        setSigner(null);
        setAddress(null);
        return;
      }
      try {
        let s;
        if (account.kind === "demo" && isLocal) {
          s = HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, `m/44'/60'/0'/0/${account.index}`).connect(provider);
        } else if (account.kind === "burner") {
          const b = loadBurners().find((x) => x.id === account.id);
          s = new Wallet(b?.key || account.key, provider);
        } else if (account.kind === "key" && (isLocal || cfg.identityMode === "mock")) {
          // 匯入私鑰只在體驗模式（測試幣）使用；真實模式即使分頁裡還留著舊的選擇也不採用
          s = new Wallet(account.key, provider);
        } else if (account.kind === "injected" && window.ethereum) {
          // 錢包停在別條鏈（例如 MetaMask 預設的以太坊主網）時，交易與簽章都會失敗，先切到這個網站用的鏈
          await ensureWalletChain(window.ethereum, cfg).catch(() => { throw new Error("請在錢包切換到 ME Network 測試網後重新整理"); });
          s = await new BrowserProvider(window.ethereum).getSigner();
        }
        if (!cancelled && s) {
          setBootError(null);
          setSigner(s);
          setAddress(await s.getAddress());
        }
      } catch (e) {
        if (!cancelled) setBootError(explainError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg, provider, account, isLocal]);

  // 瀏覽器錢包在使用中切換網路或帳號時重新載入，避免拿舊的連線送交易
  useEffect(() => {
    const eth = typeof window !== "undefined" ? window.ethereum : null;
    if (account?.kind !== "injected" || !eth?.on) return;
    const reload = () => window.location.reload();
    eth.on("chainChanged", reload);
    eth.on("accountsChanged", reload);
    return () => {
      eth.removeListener?.("chainChanged", reload);
      eth.removeListener?.("accountsChanged", reload);
    };
  }, [account]);

  const chooseAccount = useCallback((a) => {
    setAccount(a);
    save(a);
  }, []);

  const notify = useCallback((kind, text, ms = 4000, link = null) => {
    clearTimeout(toastTimer.current);
    setToast({ kind, text, link });
    if (ms) toastTimer.current = setTimeout(() => setToast(null), ms);
  }, []);
  /** 區塊瀏覽器的交易連結（本機鏈沒有瀏覽器時回傳 null） */
  const txLink = useCallback((hash) => explorerTxUrl(cfg?.explorer, PASS_URL, hash), [cfg]);

  // 體驗錢包第一次使用：自動領測試幣（每個錢包每個分頁只申請一次；餘額夠時服務會略過）
  useEffect(() => {
    if (!cfg?.faucet || account?.kind !== "burner" || !address) return;
    const flag = `fairticket.faucet.${address}`;
    try {
      if (sessionStorage.getItem(flag)) return;
      sessionStorage.setItem(flag, "1");
    } catch {
      /* 無痕模式 */
    }
    notify("pending", "體驗錢包建立好了，正在領取測試幣（約 10 秒）…", 0);
    requestFaucet(address)
      .then((r) => notify("success", "測試幣已到帳，可以開始買票了", 6000, r.txHash ? explorerTxUrl(cfg.explorer, PASS_URL, r.txHash) : null))
      .catch(() => notify("error", "領取測試幣失敗，請稍後重新整理再試", 6000));
  }, [cfg, account, address, notify]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  // 體驗模式（模擬身分、測試幣）可以直接在瀏覽器建立錢包
  const canBurner = !!cfg && !isLocal && cfg.identityMode === "mock";
  const createBurner = useCallback((role = "粉絲") => {
    const n = loadBurners().filter((b) => b.name.startsWith(role)).length + 1;
    const b = addBurner(`${role} ${n}`);
    chooseAccount({ kind: "burner", id: b.id, key: b.key });
  }, [chooseAccount]);
  /** 沒有帳號時：體驗模式直接建立體驗錢包（領完測試幣再按一次），其他模式提示選帳號 */
  const needAccount = useCallback((role = "粉絲") => {
    if (canBurner) return createBurner(role);
    notify("error", "請先在右上角選擇帳號");
  }, [canBurner, createBurner, notify]);

  /** 送出交易：顯示「處理中」，完成後重新整理資料。失敗時回傳 null 並顯示白話錯誤。 */
  const send = useCallback(
    async (fn, { pending = "處理中…", success = "完成", context } = {}) => {
      if (!signer) {
        needAccount();
        return null;
      }
      notify("pending", pending, 0);
      try {
        const writable = contract.connect(signer);
        const tx = await fn(writable);
        const rc = await tx.wait();
        notify("success", typeof success === "function" ? success(rc) : success, 6000, txLink(tx.hash));
        refresh();
        return rc;
      } catch (e) {
        console.error(e);
        notify("error", explainTransactionError(e, contract.interface, context), 6000);
        return null;
      }
    },
    [signer, contract, notify, refresh, txLink, needAccount]
  );

  /**
   * 不涉及付款的操作：平台有開放代付時，粉絲只要簽名（不付手續費）；否則用自己的錢包送交易。
   * @param kind relay.js 的 KIND
   * @param params Action 的 a、b、c、to
   * @param direct 沒有代付時改用的合約呼叫，例如 (c) => c.withdraw()
   */
  const act = useCallback(
    async (kind, params, direct, { pending = "處理中…", success = "完成", context } = {}) => {
      if (!cfg?.relay) return send(direct, { pending, success, context });
      if (!signer) {
        needAccount();
        return null;
      }
      notify("pending", `${pending}（手續費由平台代付）`, 0);
      let submitted = false;
      try {
        const nonce = await contract.sigNonces(address);
        const action = makeAction(kind, { ...params, nonce, deadline: chainNow() + 600 });
        const sig = await signAction(signer, { chainId: cfg.chainId, contract: cfg.contract }, action);
        submitted = true;
        const r = await relayAction(actionJson(action), sig);
        notify("success", success, 6000, txLink(r.txHash));
        refresh();
        return r;
      } catch (e) {
        // C-13：平台暫停代付（保留額度不足）→ 改由自己的錢包送出
        if (e.code === "RELAY_DISABLED") return send(direct, { pending, success, context });
        console.error(e);
        // 合約會拒絕的操作：服務回傳錯誤名稱，轉成白話訊息
        const name = e.code === "RELAY_REJECTED" ? e.detail : null;
        notify("error", name ? explainError({ code: "CALL_EXCEPTION", revert: { name } }, contract.interface, context) : submitted ? explainTransactionError(e, contract.interface, context) : explainError(e, contract.interface, context), 6000);
        return null;
      }
    },
    [cfg, signer, contract, address, chainNow, send, notify, refresh, txLink, needAccount]
  );

  const value = {
    cfg, bootError, provider, contract, isLocal, account, chooseAccount, signer, address,
    chainNow, syncTime, tick, refresh, toast, notify, send, act, txLink, canBurner, createBurner, needAccount,
  };
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export const useApp = () => useContext(AppCtx);

/** 依 tick 重新載入的非同步資料 */
/** 最近一次被限流的時間（毫秒），給 Loading 用 */
export let rateLimitedAt = 0;

export function useLoad(fn, deps = []) {
  const { tick } = useApp();
  const [state, setState] = useState({ data: null, error: null, loading: true });
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    Promise.resolve()
      .then(fn)
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => {
        console.error(error);
        if (alive) setState({ data: null, error, loading: false });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);
  return state;
}

/** 每秒更新，用於倒數 */
export function useNow() {
  const { chainNow } = useApp();
  const [now, setNow] = useState(chainNow());
  useEffect(() => {
    const t = setInterval(() => setNow(chainNow()), 1000);
    return () => clearInterval(t);
  }, [chainNow]);
  return now;
}
