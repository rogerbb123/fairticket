"""LLM 中文說明（AI-4，規格書 13.3 第 5 點）。

把每個高／中風險帳號分數最高的 3 項特徵交給 Claude，產生 50 字以內、主辦方看得懂的說明。
提示詞中只有特徵數值，不放入任何身分資訊（地址、匿名代號都不送出）。

產生方式由 .env 的 LLM_BACKEND 決定（claude-cli／api／gemini／opencode／template，見 llm.py）；
任何一種失敗（未安裝、逾時、格式錯誤、餘額不足）都改用模板，demo 不會中斷。
"""
from __future__ import annotations

import json
import logging

import pandas as pd

from . import llm
from .llm import LLMUnavailable
from .models import FEATURE_LABELS

log = logging.getLogger(__name__)

SYSTEM = (
    "你是票務平台的風險分析助理，協助活動主辦方審查可能的黃牛人頭帳號。"
    "根據每個帳號的可疑特徵與數值，用繁體中文寫一句 50 字以內的白話說明，讓沒有技術背景的主辦方看懂為什麼它可疑。"
    "只陳述資料顯示的事實（例如「與其他 18 個帳號由同一錢包注資」），不要下定論說對方一定是黃牛，"
    "不要使用「nullifier」「雜湊」「gas」等技術詞。"
)

SCHEMA = {
    "type": "object",
    "properties": {
        "explanations": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "text": {"type": "string"}},
                "required": ["id", "text"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["explanations"],
    "additionalProperties": False,
}


def _parse_reason(reason: str) -> tuple[str, str]:
    key, _, val = reason.partition("=")
    return key, val


MAX_LEN = 50  # 規格書 AI-4：說明 50 字以內


def _duration(sec: float) -> str:
    """秒數轉成主辦方好讀的單位：2 分鐘以內用秒，以上用分鐘"""
    sec = int(sec)
    return f"{sec} 秒" if sec < 120 else f"{round(sec / 60)} 分鐘"


def template_explanation(row: pd.Series) -> str:
    """不呼叫 LLM 的固定模板說明（50 字以內；放不下的特徵整句省略，不截斷句子）"""
    parts = []
    for r in row["top_reasons"]:
        k, v = _parse_reason(r)
        if k == "funder_fanin":
            parts.append(f"與其他 {int(float(v)) - 1} 個帳號由同一錢包注資")
        elif k == "reg_delay_sec":
            # 不到 1 秒時不寫「0 秒」（測試網實測：同一區塊內登記）
            parts.append(f"開放 {_duration(max(float(v), 1))}內就登記")
        elif k == "wallet_age_hr":
            parts.append("錢包建立不到 1 小時" if float(v) < 1 else f"錢包僅建立 {float(v):.0f} 小時")
        elif k == "funded_exact_price":
            parts.append("收到的金額剛好是票價加手續費")
        elif k == "gave_away_all":
            parts.append("把自己的票全部轉給別人")
        elif k == "transfer_discount":
            parts.append(f"轉讓價比原價低 {float(v) * 100:.0f}%")
        elif k == "sweep_fanin":
            parts.append(f"錢轉到一個也收了 {int(float(v))} 位登記者款項的錢包")
        elif k == "layered_funding":
            parts.append(f"資金經中間錢包分兩層發給 {int(float(v))} 個帳號")
        elif k == "cluster_size":
            parts.append(f"所屬群組共 {int(float(v))} 人")
        elif k == "cluster_reg_spread_sec":
            parts.append("群組成員幾乎同時登記" if float(v) < 1 else f"群組成員登記時間只相差約 {_duration(float(v))}")
    text = ""
    for p in parts[:3]:
        candidate = f"{text}，{p}" if text else p
        if len(candidate) + 1 <= MAX_LEN:  # +1 是句號
            text = candidate
    return (text or "多項行為與一般粉絲明顯不同") + "。"


def _payload(rows: pd.DataFrame) -> list[dict]:
    items = []
    for i, (_, row) in enumerate(rows.iterrows()):
        feats = []
        for r in row["top_reasons"]:
            k, v = _parse_reason(r)
            feats.append({"特徵": FEATURE_LABELS.get(k, k), "數值": v})
        items.append({
            "id": i,
            "風險分數": int(row["risk_score"]),
            "所屬群組人數": int(row["cluster_size"]),
            "可疑特徵": feats,
        })
    return items


def _prompt(targets: pd.DataFrame) -> str:
    return (
        "以下是 AI 偵測標記出的可疑帳號（只有特徵數值，沒有身分資訊）。"
        "請為每個帳號寫一句 50 字以內的中文說明，依 id 回傳。\n\n"
        + json.dumps(_payload(targets), ensure_ascii=False, indent=1)
    )


def _to_map(data) -> dict[int, str]:
    if not isinstance(data, dict) or not isinstance(data.get("explanations"), list):
        raise LLMUnavailable("回應缺少 explanations")
    return {int(e["id"]): str(e["text"]) for e in data["explanations"] if isinstance(e, dict) and "id" in e and "text" in e}


def backend() -> str:
    return llm.backend()


def explain(scored: pd.DataFrame, use_llm: bool | None = None) -> pd.Series:
    """為中、高風險帳號產生說明；低風險帳號留空。use_llm=False 強制用模板（測試用）。"""
    out = pd.Series("", index=scored.index, dtype=object)
    targets = scored[scored["level"].isin(["high", "medium"])]
    if targets.empty:
        return out
    for idx, row in targets.iterrows():
        out[idx] = template_explanation(row)

    mode = "template" if use_llm is False else backend()
    if mode == "template":
        return out

    try:
        got = _to_map(llm.call_json(SYSTEM, _prompt(targets), SCHEMA, mode=mode))
        hit = 0
        for i, idx in enumerate(targets.index):
            # 超過 50 字就保留模板，不截斷（截斷會留下半句話）
            if i in got and 0 < len(got[i].strip()) <= MAX_LEN:
                out[idx] = got[i].strip()
                hit += 1
        log.info("LLM（%s）說明 %d／%d 個帳號", mode, hit, len(targets))
    except (LLMUnavailable, json.JSONDecodeError, KeyError, ValueError, TypeError) as e:
        log.warning("LLM（%s）無法使用，改用模板：%s", mode, e)
    return out
