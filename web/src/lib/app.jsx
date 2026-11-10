import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { BrowserProvider, Contract, FetchRequest, HDNodeWallet, JsonRpcProvider, Network, Wallet } from "ethers";
import { getConfig, getHealth, relayAction } from "./api";
import { actionJson, makeAction, signAction } from "./relay";
import { PASS_URL } from "./config";
import { explainError } from "./errors";

// Hardhat 公開的測試助記詞：只用在本機鏈（chainId 31337）
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const AppCtx = createContext(null);
const STORAGE_KEY = "fairticket.account";

function readSaved() {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
  } catch {
    return null;
  }
}
function save(v) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(v));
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
      .then(setCfg)
      .catch((e) => setBootError(e.message));
  }, []);

  const provider = useMemo(() => {
    if (!cfg) return null;
    const req = new FetchRequest(`${PASS_URL}/v1/rpc`);
    return new JsonRpcProvider(req, Network.from(cfg.chainId), { staticNetwork: true, batchMaxCount: 20, pollingInterval: 2000 });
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
        } else if (account.kind === "key") {
          s = new Wallet(account.key, provider);
        } else if (account.kind === "injected" && window.ethereum) {
          s = await new BrowserProvider(window.ethereum).getSigner();
        }
        if (!cancelled && s) {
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

  const chooseAccount = useCallback((a) => {
    setAccount(a);
    save(a);
  }, []);

  const notify = useCallback((kind, text, ms = 4000) => {
    clearTimeout(toastTimer.current);
    setToast({ kind, text });
    if (ms) toastTimer.current = setTimeout(() => setToast(null), ms);
  }, []);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  /** 送出交易：顯示「處理中」，完成後重新整理資料。失敗時回傳 null 並顯示白話錯誤。 */
  const send = useCallback(
    async (fn, { pending = "處理中…", success = "完成" } = {}) => {
      if (!signer) {
        notify("error", "請先在右上角選擇帳號");
        return null;
      }
      notify("pending", pending, 0);
      try {
        const writable = contract.connect(signer);
        const tx = await fn(writable);
        const rc = await tx.wait();
        notify("success", success);
        refresh();
        return rc;
      } catch (e) {
        console.error(e);
        notify("error", explainError(e, contract.interface), 6000);
        return null;
      }
    },
    [signer, contract, notify, refresh]
  );

  /**
   * 不涉及付款的操作：平台有開放代付時，粉絲只要簽名（不付手續費）；否則用自己的錢包送交易。
   * @param kind relay.js 的 KIND
   * @param params Action 的 a、b、c、to
   * @param direct 沒有代付時改用的合約呼叫，例如 (c) => c.withdraw()
   */
  const act = useCallback(
    async (kind, params, direct, { pending = "處理中…", success = "完成" } = {}) => {
      if (!cfg?.relay) return send(direct, { pending, success });
      if (!signer) {
        notify("error", "請先在右上角選擇帳號");
        return null;
      }
      notify("pending", `${pending}（手續費由平台代付）`, 0);
      try {
        const nonce = await contract.sigNonces(address);
        const action = makeAction(kind, { ...params, nonce, deadline: chainNow() + 600 });
        const sig = await signAction(signer, { chainId: cfg.chainId, contract: cfg.contract }, action);
        const r = await relayAction(actionJson(action), sig);
        notify("success", success);
        refresh();
        return r;
      } catch (e) {
        console.error(e);
        // 合約會拒絕的操作：服務回傳錯誤名稱，轉成白話訊息
        const name = e.code === "RELAY_REJECTED" ? e.detail : null;
        notify("error", name ? explainError({ revert: { name } }, contract.interface) : explainError(e, contract.interface), 6000);
        return null;
      }
    },
    [cfg, signer, contract, address, chainNow, send, notify, refresh]
  );

  const value = {
    cfg, bootError, provider, contract, isLocal, account, chooseAccount, signer, address,
    chainNow, syncTime, tick, refresh, toast, notify, send, act,
  };
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export const useApp = () => useContext(AppCtx);

/** 依 tick 重新載入的非同步資料 */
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
