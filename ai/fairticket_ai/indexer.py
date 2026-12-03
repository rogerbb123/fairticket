"""從鏈上讀取合約事件與資金轉帳（AI-1，規格書 13.1）。

ME 測試網實測（2026-11）：約 4.9 秒一個區塊、eth_getLogs 一次最多 10,000 個區塊、支援批次 JSON-RPC、
區塊瀏覽器沒有開放 API。所以：
- 合約事件：每次查 LOG_CHUNK 個區塊、只查本合約，在本機解碼。
- 資金轉帳：EVM 節點無法「依地址查交易」，只能逐塊讀。用批次請求（一次 100 塊）＋多執行緒，
  並把結果存成快取（ai/data/chain-cache-*.json），之後只補抓新區塊。AI 服務啟動時就在背景同步，
  主辦方按「重新分析」時通常只剩幾個新區塊。
- 掃描範圍：部署前 WALLET_AGE_LOOKBACK_DAYS 天，但最多 MAX_PREDEPLOY_BLOCKS 塊（測試網 60 天約 105 萬塊，
  不可能全掃）。範圍外才出現的錢包，年齡會被視為「至少回溯上限」，這是已知限制。
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache

import pandas as pd
import requests
from web3 import Web3

from .config import DATA_DIR, NETWORK, RPC_URL, WALLET_AGE_LOOKBACK_DAYS, load_abi, load_deployment
from .data import EventData

log = logging.getLogger(__name__)

LOG_CHUNK = int(os.getenv("INDEXER_LOG_CHUNK", "10000"))
BLOCK_BATCH = int(os.getenv("INDEXER_BLOCK_BATCH", "100"))
WORKERS = int(os.getenv("INDEXER_WORKERS", "4"))
MAX_PREDEPLOY_BLOCKS = int(os.getenv("INDEXER_MAX_PREDEPLOY_BLOCKS", "60000"))  # 測試網約 3.4 天
RPC_TIMEOUT = 30

EVENT_NAMES = ["Registered", "QueueJoined", "Ordered", "TicketClaimed", "TicketMatched", "TicketReleased", "TicketReclaimed", "TicketTransferred", "CheckedIn"]


@lru_cache(maxsize=1)
def connect():
    w3 = Web3(Web3.HTTPProvider(RPC_URL, request_kwargs={"timeout": RPC_TIMEOUT}))
    dep = load_deployment()
    contract = w3.eth.contract(address=Web3.to_checksum_address(dep["address"]), abi=load_abi())
    return w3, contract, dep


def get_event_params(event_id: int) -> dict:
    _, contract, _ = connect()
    info, status = contract.functions.getEventInfo(event_id).call()
    # 與合約 FairTicketBase.EventInfo 欄位順序相同
    keys = ["organizer", "mode", "maxPerPerson", "royaltyBps", "transferLimit", "onePerHolder", "zoneCount", "batchSecs",
            "regStart", "regEnd", "startTime", "revealDeadline", "seedCommit", "drawBlock", "randomness", "drawCursor",
            "winners", "status"]
    d = dict(zip(keys, info))
    d["effectiveStatus"] = status
    # 票價與張數在票區裡；多票區（分批搶購）以最低票價作為「剛好票價」特徵的基準
    zones = contract.functions.getZones(event_id).call() if int(d["organizer"], 16) else []
    d["price"] = min((z[0] for z in zones), default=0)
    d["supply"] = sum(z[1] for z in zones)
    return d


# ---- 原始 JSON-RPC（批次） ----

_session = requests.Session()


def _rpc_batch(calls: list[tuple[str, list]]) -> list:
    """一次送出多個 JSON-RPC 呼叫，依原順序回傳結果；失敗重試 2 次"""
    payload = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
    for attempt in range(3):
        try:
            r = _session.post(RPC_URL, json=payload, timeout=RPC_TIMEOUT)
            r.raise_for_status()
            res = r.json()
            if isinstance(res, dict):  # 節點不支援批次時會回單一錯誤
                raise RuntimeError(res.get("error", {}).get("message", "批次請求失敗"))
            by_id = {x["id"]: x for x in res}
            out = []
            for i in range(len(calls)):
                x = by_id.get(i, {})
                if "error" in x:
                    raise RuntimeError(x["error"].get("message", "RPC 錯誤"))
                out.append(x.get("result"))
            return out
        except (requests.RequestException, RuntimeError, ValueError) as e:
            if attempt == 2:
                raise
            log.warning("RPC 批次失敗，重試：%s", e)
            time.sleep(1 + attempt)
    return []


def _hex(n: int) -> str:
    return hex(n)


# ---- 快取 ----

class ChainCache:
    """本合約的事件與期間內所有資金轉帳。檔案依網路與合約地址區分，換合約自動重建。"""

    def __init__(self, network: str, contract_addr: str, deploy_block: int, anchor: str):
        self.path = DATA_DIR / f"chain-cache-{network}-{contract_addr.lower()[2:10]}.json"
        self.lock = threading.Lock()
        self.deploy_block = deploy_block
        # 部署區塊的雜湊：本機鏈每次重建時合約地址與部署區塊都一樣，只有雜湊不同，用它辨識是不是同一條鏈
        self.anchor = anchor
        self.logs: list[dict] = []        # {name, block, tx, idx, args}
        self.fundings: list[list] = []    # [from, to, amount_wei(str), block_time, tx_hash]
        self.block_times: dict[int, int] = {}
        self.logs_cursor = deploy_block   # 下一個要查事件的區塊
        self.scan_start: int | None = None
        self.scan_cursor: int | None = None  # 下一個要讀完整內容的區塊
        self.mirrored = [0, 0]            # 已備份到 Supabase 的 [事件數, 轉帳數]
        self._load()

    def _load(self):
        if not self.path.exists():
            return
        try:
            d = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            log.warning("鏈上快取損毀，重新建立")
            return
        if d.get("deploy_block") != self.deploy_block or d.get("anchor") != self.anchor:
            log.info("偵測到新的鏈（重新部署），重建鏈上快取")
            return
        self.logs = d["logs"]
        self.fundings = d["fundings"]
        self.block_times = {int(k): v for k, v in d["block_times"].items()}
        self.logs_cursor = d["logs_cursor"]
        self.scan_start = d["scan_start"]
        self.scan_cursor = d["scan_cursor"]
        self.mirrored = d.get("mirrored", [0, 0])

    def save(self):
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({
            "deploy_block": self.deploy_block, "anchor": self.anchor, "logs": self.logs, "fundings": self.fundings,
            "block_times": self.block_times, "logs_cursor": self.logs_cursor,
            "scan_start": self.scan_start, "scan_cursor": self.scan_cursor, "mirrored": self.mirrored,
        }), encoding="utf-8")
        tmp.replace(self.path)


def _block_time(cache: ChainCache, numbers: list[int]) -> None:
    missing = sorted({n for n in numbers if n not in cache.block_times})
    for i in range(0, len(missing), BLOCK_BATCH):
        part = missing[i:i + BLOCK_BATCH]
        for n, blk in zip(part, _rpc_batch([("eth_getBlockByNumber", [_hex(n), False]) for n in part])):
            cache.block_times[n] = int(blk["timestamp"], 16)


def _first_block_at_or_after(cache: ChainCache, ts: int, lo: int, hi: int) -> int:
    while lo < hi:
        mid = (lo + hi) // 2
        _block_time(cache, [mid])
        if cache.block_times[mid] < ts:
            lo = mid + 1
        else:
            hi = mid
    return lo


def _decode_args(contract, name: str, raw: dict) -> dict:
    ev = getattr(contract.events, name)()
    d = ev.process_log(raw)
    out = {}
    for k, v in d["args"].items():
        if isinstance(v, (bytes, bytearray)):
            out[k] = "0x" + bytes(v).hex()
        elif isinstance(v, str):
            out[k] = v.lower()
        else:
            out[k] = int(v) if isinstance(v, int) else v
    return out


def _sync_logs(cache: ChainCache, contract, latest: int) -> int:
    topics = {}
    for name in EVENT_NAMES:
        abi = next((e for e in contract.abi if e.get("type") == "event" and e["name"] == name), None)
        if abi is None:  # C-16：舊部署沒有取回事件。
            continue
        sig = f"{name}({','.join(i['type'] for i in abi['inputs'])})"
        topics["0x" + Web3.keccak(text=sig).hex().removeprefix("0x")] = name
    new = 0
    start = cache.logs_cursor
    while start <= latest:
        end = min(start + LOG_CHUNK - 1, latest)
        (raw_logs,) = _rpc_batch([("eth_getLogs", [{"fromBlock": _hex(start), "toBlock": _hex(end), "address": contract.address}])])
        for lg in raw_logs:
            name = topics.get(lg["topics"][0])
            if not name:
                continue
            raw = {**lg, "blockNumber": int(lg["blockNumber"], 16), "logIndex": int(lg["logIndex"], 16),
                   "transactionIndex": int(lg["transactionIndex"], 16), "topics": [bytes.fromhex(t[2:]) for t in lg["topics"]],
                   "data": bytes.fromhex(lg["data"][2:]), "transactionHash": bytes.fromhex(lg["transactionHash"][2:]),
                   "blockHash": bytes.fromhex(lg["blockHash"][2:])}
            cache.logs.append({"name": name, "block": raw["blockNumber"], "tx": lg["transactionHash"], "idx": raw["logIndex"],
                               "args": _decode_args(contract, name, raw)})
            new += 1
        cache.logs_cursor = end + 1
        start = end + 1
    _block_time(cache, [lg["block"] for lg in cache.logs])
    return new


def _fetch_full_blocks(numbers: list[int]) -> list[dict]:
    return _rpc_batch([("eth_getBlockByNumber", [_hex(n), True]) for n in numbers])


def _sync_fundings(cache: ChainCache, latest: int, budget: int | None) -> int:
    if cache.scan_start is None:
        lookback_start = max(0, cache.deploy_block - MAX_PREDEPLOY_BLOCKS)
        _block_time(cache, [cache.deploy_block])
        target_ts = cache.block_times[cache.deploy_block] - WALLET_AGE_LOOKBACK_DAYS * 86400
        cache.scan_start = _first_block_at_or_after(cache, target_ts, lookback_start, cache.deploy_block)
        cache.scan_cursor = cache.scan_start
        log.info("資金轉帳掃描範圍：區塊 %d 起（部署於 %d）", cache.scan_start, cache.deploy_block)
    end = latest if budget is None else min(latest, cache.scan_cursor + budget - 1)
    if cache.scan_cursor > end:
        return 0
    batches = [list(range(s, min(s + BLOCK_BATCH, end + 1))) for s in range(cache.scan_cursor, end + 1, BLOCK_BATCH)]
    found = 0
    # 多執行緒抓取，但依順序寫入，確保 scan_cursor 之前的區塊都已處理
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for nums, blocks in zip(batches, pool.map(_fetch_full_blocks, batches)):
            for n, blk in zip(nums, blocks):
                ts = int(blk["timestamp"], 16)
                cache.block_times[n] = ts
                for tx in blk["transactions"]:
                    v = int(tx["value"], 16)
                    if v > 0 and tx.get("to"):
                        cache.fundings.append([tx["from"].lower(), tx["to"].lower(), str(v), ts, tx["hash"]])
                        found += 1
            cache.scan_cursor = nums[-1] + 1
    return found


_caches: dict[str, ChainCache] = {}
_caches_lock = threading.Lock()


def get_cache() -> ChainCache:
    w3, contract, dep = connect()
    anchor = w3.eth.get_block(int(dep["deployBlock"]))["hash"].hex()
    key = f"{NETWORK}:{contract.address}:{dep['deployBlock']}:{anchor}"
    with _caches_lock:
        if key not in _caches:
            _caches[key] = ChainCache(NETWORK, contract.address, int(dep["deployBlock"]), anchor)
        return _caches[key]


def sync(budget: int | None = None) -> dict:
    """把快取同步到最新區塊。budget：這次最多讀幾個完整區塊（背景同步分段進行）"""
    w3, contract, _ = connect()
    cache = get_cache()
    with cache.lock:
        latest = w3.eth.block_number
        t = time.time()
        n_logs = _sync_logs(cache, contract, latest)
        n_fund = _sync_fundings(cache, latest, budget)
        cache.save()
        behind = max(0, latest + 1 - cache.scan_cursor)
        if n_logs or n_fund or behind:
            log.info("鏈上同步：新事件 %d、新轉帳 %d、尚未掃描 %d 塊（%.1f 秒）", n_logs, n_fund, behind, time.time() - t)
        return {"latest": latest, "behind": behind, "logs": len(cache.logs), "fundings": len(cache.fundings)}


def status() -> dict | None:
    """背景同步進度（不連鏈，只讀快取）：get_cache 會問 RPC，節點卡住時健康檢查也會跟著卡，所以只讀已建立的快取"""
    with _caches_lock:
        cache = next(reversed(_caches.values()), None)
    if cache is None:
        return None
    return {"logsCursor": cache.logs_cursor, "scanCursor": cache.scan_cursor, "scanStart": cache.scan_start,
            "events": len(cache.logs), "fundings": len(cache.fundings)}


def mirror_pending(push) -> None:
    """把還沒備份的事件與轉帳交給 push(logs, fundings, block_times)；成功才前進游標"""
    cache = get_cache()
    with cache.lock:
        logs = cache.logs[cache.mirrored[0]:]
        fundings = cache.fundings[cache.mirrored[1]:]
        times = dict(cache.block_times)
    if not logs and not fundings:
        return
    if push(logs, fundings, times):
        with cache.lock:
            cache.mirrored = [cache.mirrored[0] + len(logs), cache.mirrored[1] + len(fundings)]
            cache.save()


def start_background_sync(interval_sec: float = 15, budget: int = 5000, on_synced=None) -> threading.Thread:
    """AI 服務啟動時呼叫：先分段補完歷史，之後定期跟上新區塊。on_synced(push) 用來備份到 Supabase。"""
    def loop():
        while True:
            try:
                st = sync(budget=budget)
                if on_synced:
                    mirror_pending(on_synced)
                time.sleep(0.2 if st["behind"] > 0 else interval_sec)
            except Exception as e:  # 測試網不穩時不讓執行緒死掉
                log.warning("背景同步失敗，稍後重試：%s", e)
                time.sleep(interval_sec)
    th = threading.Thread(target=loop, name="chain-sync", daemon=True)
    th.start()
    return th


def effective_releases(logs: list[dict]) -> list[dict]:
    """C-16：按區塊與 log 順序，只抵銷同票最近一次尚未配對的釋出。"""
    releases = []
    pending = {}
    cancelled = set()
    for lg in sorted(logs, key=lambda x: (x["block"], x["idx"])):
        token = lg["args"].get("tokenId")
        if lg["name"] == "TicketReleased":
            pending[token] = len(releases)
            releases.append(lg)
        elif lg["name"] == "TicketReclaimed":
            if token in pending:
                cancelled.add(pending.pop(token))
        elif lg["name"] in ("TicketMatched", "TicketClaimed", "TicketTransferred"):
            pending.pop(token, None)
    return [lg for i, lg in enumerate(releases) if i not in cancelled]


def load_event_data(event_id: int) -> EventData:
    w3, _, _ = connect()
    params = get_event_params(event_id)
    if int(params["organizer"], 16) == 0:
        raise ValueError(f"活動 {event_id} 不存在")
    sync()  # 補完剩下的區塊（背景同步已跑過時只剩幾塊）
    cache = get_cache()
    with cache.lock:
        logs = [lg for lg in cache.logs if lg["args"].get("eventId") == event_id]
        bt = cache.block_times
        latest_t = bt.get(cache.scan_cursor - 1) or int(w3.eth.get_block("latest")["timestamp"])
        fundings = [f[:4] for f in cache.fundings]  # 第 5 欄是交易雜湊，只用於備份

    def rows(name):
        return [(lg, bt[lg["block"]]) for lg in logs if lg["name"] == name]

    regs = [(lg["args"]["nullifier"], lg["args"]["wallet"], t, kind)
            for name, kind in (("Registered", "register"), ("QueueJoined", "join_queue"), ("Ordered", "order")) for lg, t in rows(name)]
    acq = [(lg["args"]["tokenId"], lg["args"]["nullifier"], lg["args"]["wallet"], t, "claim") for lg, t in rows("TicketClaimed")]
    acq += [(lg["args"]["tokenId"], lg["args"]["nullifier"], lg["args"]["buyer"], t, "match") for lg, t in rows("TicketMatched")]
    rel = [(lg["args"]["tokenId"], lg["args"]["nullifier"], lg["args"]["seller"], t) for lg in effective_releases(logs) for t in [bt[lg["block"]]]]
    trs = [(lg["args"]["tokenId"], lg["args"]["fromNullifier"], lg["args"]["toNullifier"], lg["args"]["from"], lg["args"]["to"], t,
            int(lg["args"].get("price", 0)))
           for lg, t in rows("TicketTransferred")]
    chk = [(lg["args"]["tokenId"], t) for lg, t in rows("CheckedIn")]
    log.info("活動 %s：%d 筆登記、快取中 %d 筆資金轉帳", event_id, len(regs), len(fundings))

    f = pd.DataFrame(fundings, columns=["from_wallet", "to_wallet", "amount_wei", "block_time"])
    f["amount_wei"] = f["amount_wei"].map(int)
    return EventData(
        event_id=event_id,
        price_wei=int(params["price"]),
        reg_start=int(params["regStart"]),
        start_time=int(params["startTime"]),
        now=int(latest_t),
        registrations=pd.DataFrame(regs, columns=["nullifier", "wallet", "block_time", "kind"]),
        fundings=f,
        acquisitions=pd.DataFrame(acq, columns=["token_id", "nullifier", "wallet", "block_time", "kind"]),
        releases=pd.DataFrame(rel, columns=["token_id", "nullifier", "wallet", "block_time"]),
        transfers=pd.DataFrame(trs, columns=["token_id", "from_nullifier", "to_nullifier", "from_wallet", "to_wallet", "block_time", "price_wei"]),
        checkins=pd.DataFrame(chk, columns=["token_id", "block_time"]),
    )
