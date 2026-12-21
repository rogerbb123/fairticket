"""風險分數 API（規格書 13.7）。分數只給該場主辦方看（第 9 節隱私需求），以錢包簽章驗證身分。

主辦方用錢包對以下訊息做 EIP-191 簽章，放在 header：
  X-FT-Address、X-FT-Timestamp、X-FT-Signature
  訊息："FairTicket 風險儀表板\n活動:{eventId}\n時間:{timestamp}"
簽章 5 分鐘內有效，且地址必須是鏈上該場活動的主辦方。

啟動：uvicorn fairticket_ai.api:app --port 8100
"""
from __future__ import annotations

import logging
import math
import threading
import os
import time

from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from . import config, pipeline, posts, explain
from .explain import backend as llm_backend
from . import indexer
from .indexer import get_event_params, load_event_data
from .store import Store

logging.basicConfig(level=logging.INFO)
app = FastAPI(title="FairTicket AI 黃牛偵測")
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:5173").split(","),
    allow_methods=["*"],
    allow_headers=["*"],
)
store = Store()
SIG_TTL = 300
# C-18：每場串行檢查與分析，成功完成後才開始冷卻。
_recompute_locks: dict[int, threading.Lock] = {}
_recompute_guard = threading.Lock()
_recompute_success: dict[int, float] = {}
# 值是本次背景工作的識別物件，舊工作結束時不能清掉新工作的狀態。
_explaining: dict[int, object] = {}


def _finish_explanations(event_id, scored, computed_at, token, target_store, lock):
    try:
        texts = explain.explain(scored)
        updates = {
            row["nullifier"]: texts.loc[idx]
            for idx, row in scored.iterrows() if row["level"] in ("medium", "high")
        }
        with lock:
            target_store.update_explanations(event_id, updates, computed_at)
    except Exception:
        # 不記錄例外內容，避免資料或提示詞中的資訊被寫入日誌。
        logging.getLogger(__name__).warning("背景說明失敗，保留模板說明")
    finally:
        with _recompute_guard:
            if _explaining.get(event_id) is token:
                _explaining.pop(event_id, None)


@app.on_event("startup")
def _start_sync():
    # 背景同步鏈上事件與資金轉帳，主辦方按「重新分析」時不必從頭掃描（AI_BACKGROUND_SYNC=off 可關閉）
    if os.getenv("AI_BACKGROUND_SYNC", "on") != "off":
        try:
            indexer.start_background_sync(on_synced=store.mirror_chain)
        except Exception as e:  # 合約尚未部署等情況：不擋服務啟動，重新分析時再同步
            logging.getLogger(__name__).warning("背景同步未啟動：%s", e)


# 操作名稱：每個路由一種，簽章只能用在那一個操作（G-9）
OPERATIONS = {"view", "recompute", "review", "post-check", "post-list", "post-samples"}


def admin_message(event_id: int, ts: int, operation: str, deployment: str) -> str:
    """主辦方簽章的內容。綁定部署代號與操作（G-9）：體驗模式或別的操作的簽章，不能拿來看真實模式同編號活動的分數"""
    return f"FairTicket 風險儀表板\n部署:{deployment}\n操作:{operation}\n活動:{event_id}\n時間:{ts}"


def require_organizer(event_id: int, address: str | None, ts: str | None, sig: str | None, operation: str) -> None:
    if operation not in OPERATIONS:
        raise ValueError(f"未知的操作：{operation}")
    if not (address and ts and sig):
        raise HTTPException(401, {"code": "AUTH_REQUIRED", "message": "請用主辦方錢包簽章登入"})
    try:
        t = int(ts)
    except ValueError:
        raise HTTPException(400, {"code": "BAD_REQUEST", "message": "時間格式錯誤"})
    if abs(time.time() - t) > SIG_TTL:
        raise HTTPException(401, {"code": "AUTH_EXPIRED", "message": "登入已過期，請重新簽章"})
    try:
        signer = Account.recover_message(encode_defunct(text=admin_message(event_id, t, operation, store.deployment_id)), signature=sig)
    except Exception:
        raise HTTPException(401, {"code": "AUTH_INVALID", "message": "簽章無效"})
    if signer.lower() != address.lower():
        raise HTTPException(401, {"code": "AUTH_INVALID", "message": "簽章與地址不符"})
    try:
        organizer = get_event_params(event_id)["organizer"]
    except Exception:
        raise HTTPException(502, {"code": "CHAIN_UNAVAILABLE", "message": "網路忙碌，請稍後再試"})
    if organizer.lower() != signer.lower():
        raise HTTPException(403, {"code": "NOT_ORGANIZER", "message": "只有這場活動的主辦方能查看風險分數"})


@app.get("/v1/health")
def health():
    mode = llm_backend()
    sync = indexer.status()
    return {"ok": True, "llm": mode != "template", "llmBackend": mode, "supabase": store.sb is not None, "chainSync": sync,
            # 公開地址：讓部署檢查與攻擊重播確認發幣／資金來源錢包有被當成交易所，不會把所有人連成一群
            "knownExchanges": sorted(config.known_exchanges() - {config.SIM_EXCHANGE}),
            "deployment": store.deployment_id}  # 主辦方簽章要寫進這個部署代號（G-9）


@app.get("/v1/risk/{event_id}")
def get_risk(event_id: int, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
             x_ft_signature: str | None = Header(None)):
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "view")
    with _recompute_guard:
        explaining = event_id in _explaining
    rows = store.load(event_id)
    return {"eventId": event_id, "computed": bool(rows), "accounts": rows, "graph": store.load_graph(event_id),
            "explaining": explaining}


@app.post("/v1/risk/{event_id}/recompute")
def recompute(event_id: int, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
              x_ft_signature: str | None = Header(None)):
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "recompute")
    with _recompute_guard:
        lock = _recompute_locks.setdefault(event_id, threading.Lock())
    with lock:
        last = _recompute_success.get(event_id)
        if config.RECOMPUTE_COOLDOWN_SEC > 0 and last is not None:
            remaining = math.ceil(config.RECOMPUTE_COOLDOWN_SEC - (time.monotonic() - last))
            if remaining > 0:
                raise HTTPException(429, {"code": "RATE_LIMITED", "message": f"剛分析過，請 {remaining} 秒後再試"})
        try:
            data = load_event_data(event_id)
        except ValueError as e:
            raise HTTPException(404, {"code": "EVENT_NOT_FOUND", "message": str(e)})
        except Exception as e:
            logging.getLogger(__name__).warning("讀取鏈上資料失敗：%s", e)
            raise HTTPException(502, {"code": "CHAIN_UNAVAILABLE", "message": "讀取鏈上資料失敗，請稍後再試"})
        rows, graph, scored = pipeline.run_scored(data, use_llm=False)
        store.save(event_id, rows, graph)
        accounts = store.load(event_id)
        explaining = llm_backend() != "template" and any(r["level"] in ("medium", "high") for r in accounts)
        token = object()
        with _recompute_guard:
            if explaining:
                _explaining[event_id] = token
            else:
                _explaining.pop(event_id, None)
        if explaining:
            try:
                threading.Thread(
                    target=_finish_explanations,
                    args=(event_id, scored, accounts[0]["computed_at"], token, store, lock),
                    daemon=True,
                ).start()
            except Exception:
                with _recompute_guard:
                    if _explaining.get(event_id) is token:
                        _explaining.pop(event_id, None)
                explaining = False
                logging.getLogger(__name__).warning("背景說明無法啟動，保留模板說明")
        result = {"eventId": event_id, "computed": True, "accounts": accounts, "graph": graph,
                  "explaining": explaining}
        _recompute_success[event_id] = time.monotonic()
        return result


class Review(BaseModel):
    nullifier: str
    reviewed: bool = True


@app.post("/v1/risk/{event_id}/review")
def review(event_id: int, body: Review, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
           x_ft_signature: str | None = Header(None)):
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "review")
    if not store.mark_reviewed(event_id, body.nullifier, body.reviewed):
        raise HTTPException(404, {"code": "NOT_FOUND", "message": "找不到此帳號"})
    return {"ok": True}


# ── 社群巡檢（AI-6）：只有該場主辦方能使用 ──
class PostIn(BaseModel):
    text: str


@app.post("/v1/posts/{event_id}")
def check_post(event_id: int, body: PostIn, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
               x_ft_signature: str | None = Header(None)):
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "post-check")
    text = body.text.strip()
    if not text or len(text) > 2000:
        raise HTTPException(400, {"code": "BAD_REQUEST", "message": "請貼上 1～2000 字的貼文"})
    parsed, method = posts.parse_post(text)
    try:
        price = int(get_event_params(event_id)["price"])
        match = posts.match_post(event_id, parsed, store.load(event_id), price_wei=price)
    except Exception as e:
        logging.getLogger(__name__).warning("貼文比對讀鏈失敗：%s", e)
        raise HTTPException(502, {"code": "CHAIN_UNAVAILABLE", "message": "讀取鏈上資料失敗，請稍後再試"})
    return store.save_post(event_id, {"text": text, "parsed": parsed, "method": method, "match": match})


@app.get("/v1/posts/{event_id}")
def list_posts(event_id: int, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
               x_ft_signature: str | None = Header(None)):
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "post-list")
    return {"posts": store.list_posts(event_id)}


@app.get("/v1/posts/{event_id}/samples")
def post_samples(event_id: int, x_ft_address: str | None = Header(None), x_ft_timestamp: str | None = Header(None),
                 x_ft_signature: str | None = Header(None)):
    """demo 用的自製假貼文（依鏈上票券產生），不爬真實平台。
    前面是轉賣貼文；最後 3 則是不該抓的反例（收票、原價讓票、假票號），demo 時展示 AI 不會亂抓。"""
    require_organizer(event_id, x_ft_address, x_ft_timestamp, x_ft_signature, "post-samples")
    resale = [p["text"] for p in posts.sample_posts(event_id, risk_rows=store.load(event_id))]
    negatives = [n["text"] for n in posts.sample_negatives(event_id) if n["kind"] in ("buy", "face", "fake")]
    return {"samples": resale + negatives, "negatives": len(negatives)}
