"""社群巡檢（AI-6，規格書 13.8）：解析轉賣貼文，比對鏈上票券。

1. LLM 抽出活動名稱、日期、價格、票號、座位、聯絡方式（JSON）；LLM 不可用時改用規則（正規表示式）。
2. 以活動與票號比對鏈上票券，找出被轉賣的那張票、目前持有人匿名代號與 AI 風險分數。
3. 結果存在主辦方後台，可整理成檢舉資料。

demo 只用自製的假貼文（sample_posts 依鏈上票券產生），不爬真實平台。

用法：
  python -m fairticket_ai.posts --eval 1      # 對活動 #1 的 10 則假貼文評估比對準確度（驗收：≥ 8/10）
"""
from __future__ import annotations

import argparse
import json
import logging
import re

from . import llm
from .config import DEPLOY_DIR, NETWORK
from .llm import LLMUnavailable

log = logging.getLogger(__name__)

SYSTEM = (
    "你是票務平台的社群巡檢助理。使用者會貼上一則社群貼文，請判斷是否在轉賣票券，並抽出資訊。"
    "票號是指票券編號（例如 #12、票號 12、第 12 號、No.12、token 12），不要把日期、價格、電話、座位排數、張數當成票號。"
    "價格請填數字，幣別用 MEC、TWD 或空字串。抽不到的欄位留空字串或空陣列。"
)

SCHEMA = {
    "type": "object",
    "properties": {
        "is_resale": {"type": "boolean"},
        "event_name": {"type": "string"},
        "event_date": {"type": "string"},
        "price": {"type": ["number", "null"]},
        "currency": {"type": "string"},
        "quantity": {"type": "integer"},
        "ticket_ids": {"type": "array", "items": {"type": "integer"}},
        "seat": {"type": "string"},
        "contact": {"type": "string"},
    },
    "required": ["is_resale", "event_name", "event_date", "price", "currency", "quantity", "ticket_ids", "seat", "contact"],
    "additionalProperties": False,
}

# ---- 規則解析（LLM 不可用時的備援） ----

_TICKET_PATTERNS = [
    r"(?<![A-Za-z0-9])#\s*(\d{1,7})(?!\d)",
    r"票\s*號\s*[:：]?\s*(\d{1,7})",
    r"票券\s*(?:編號|號碼)?\s*[:：]?\s*(\d{1,7})",
    r"[Nn]o\.?\s*(\d{1,7})",
    r"第\s*(\d{1,7})\s*號",
    r"(?i)token\s*#?\s*(\d{1,7})",
]


def rule_parse(text: str) -> dict:
    ids: list[int] = []
    for pat in _TICKET_PATTERNS:
        for m in re.finditer(pat, text):
            n = int(m.group(1))
            if n not in ids:
                ids.append(n)
    # AI-6：沒有既有明確票號時，補認範例的「我這有 26 號」，不影響其他寫法。
    if not ids:
        m = re.search(r"我這有\s*(\d{1,7})\s*號", text)
        if m:
            ids.append(int(m.group(1)))
    price, currency = None, ""
    # 「原價 0.01 MEC 現在 0.05 MEC」要取開價，不是原價：有好幾個 MEC 價格時跳過前面寫「原價」的
    # （2026-11-28 瀏覽器實測：demo 第一則貼文被判成原價讓票，取消按鈕沒出現）
    mec = [(float(m.group(1)), "原價" in text[max(0, m.start() - 4):m.start()]) for m in re.finditer(r"(\d+(?:\.\d+)?)\s*(?:MEC|mec)", text)]
    asking = [v for v, face in mec if not face] or [v for v, _ in mec]
    if asking:
        price, currency = asking[0], "MEC"
    else:
        m = re.search(r"(?:NT\$?|\$)\s*([\d,]+)|([\d,]+)\s*元", text)
        if m:
            price, currency = float((m.group(1) or m.group(2)).replace(",", "")), "TWD"
    contact = ""
    m = re.search(r"(?i)(line\s*(?:id)?|ig|tg|dc)\s*[:：]?\s*(@?[\w.#-]+)", text) or re.search(r"@[\w.]+", text)
    if m:
        contact = m.group(0)
    # 寫了票號又開價、不是在收票，也當成轉賣（例如「A 區 第 12 號 限時 0.025 MEC」）
    resale = _looks_like_resale(text) or (price is not None and bool(ids) and not _BUY.search(text))
    return {"is_resale": resale, "event_name": "", "event_date": "", "price": price, "currency": currency,
            "quantity": max(1, len(ids)), "ticket_ids": ids, "seat": "", "contact": contact}


_SELL = re.compile(r"售|賣|讓|出清|轉手|selling|(?<!收)出\b|誰要.{0,12}票|我這有", re.I)
_SELL_EXPLICIT = re.compile(r"售|讓售|轉讓|selling", re.I)
# 想買票的貼文（收票、徵票、求票、想買、有人要賣嗎）：含「賣」字，但不是在賣
_BUY = re.compile(r"收票|徵票|求票|求一張|求兩張|想買|有人要賣|有沒有人要賣|有人.{0,4}讓嗎|wtb|buying", re.I)


def _looks_like_resale(text: str) -> bool:
    """「收／售」同時寫算轉賣；只有想買（收票、有人要賣嗎）不算（2026-11-28 規劃審查發現）"""
    if not _SELL.search(text):
        return False
    return not _BUY.search(text) or bool(_SELL_EXPLICIT.search(text))


def parse_post(text: str, mode: str | None = None) -> tuple[dict, str]:
    """回傳（解析結果, 使用的方法 llm/rules）"""
    text = text.strip()[:2000]
    if (mode or llm.backend()) != "template":
        try:
            data = llm.call_json(SYSTEM, f"貼文內容：\n{text}", SCHEMA, mode=mode)
            data["ticket_ids"] = [int(x) for x in data.get("ticket_ids", []) if isinstance(x, (int, float)) and x >= 0]
            return data, "llm"
        except (LLMUnavailable, ValueError, TypeError) as e:
            log.warning("貼文解析改用規則：%s", e)
    return rule_parse(text), "rules"


# ---- 比對鏈上票券 ----

def _similar(a: str, b: str) -> float:
    """活動名稱相似度（字元雙字組 Jaccard）"""
    def grams(s):
        s = re.sub(r"\s+", "", s or "")
        return {s[i:i + 2] for i in range(len(s) - 1)} or ({s} if s else set())
    ga, gb = grams(a), grams(b)
    return len(ga & gb) / len(ga | gb) if ga and gb else 0.0


def event_title(event_id: int) -> str:
    p = DEPLOY_DIR / f"events-meta.{NETWORK}.json"
    try:
        meta = json.loads(p.read_text(encoding="utf-8"))
        return (meta.get(str(event_id)) or {}).get("title", "")
    except (OSError, json.JSONDecodeError):
        return ""


def match_post(event_id: int, parsed: dict, risk_rows: list[dict], price_wei: int | None = None) -> dict:
    from .indexer import connect
    _, contract, _ = connect()
    risk = {r["nullifier"].lower(): r for r in risk_rows}
    title = event_title(event_id)
    out = {"eventTitle": title, "eventNameScore": round(_similar(parsed.get("event_name", ""), title), 2) if parsed.get("event_name") else None,
           "tickets": [], "tokenId": None}
    for tid in parsed.get("ticket_ids", [])[:5]:
        rows = contract.functions.getTickets(tid, tid + 1).call()
        if not rows:
            out["tickets"].append({"tokenId": tid, "found": False})
            continue
        t = rows[0]
        holder = "0x" + bytes(t[3]).hex()
        same = int(t[1]) == event_id
        r = risk.get(holder.lower()) if same else None
        info = {
            "tokenId": tid, "found": True, "sameEvent": same, "owner": t[2], "holderPrefix": holder[:10],
            "used": bool(t[4]), "inPool": bool(t[5]),
            "risk": {"score": r["riskScore"], "level": r["level"], "reviewed": r.get("reviewed", False), "explanation": r.get("explanation", "")} if r else None,
        }
        out["tickets"].append(info)
        if same and out["tokenId"] is None:
            out["tokenId"] = tid
    if price_wei and parsed.get("currency") == "MEC" and parsed.get("price"):
        out["markup"] = round(float(parsed["price"]) * 1e18 / price_wei, 2)
    return out


# ---- 自製假貼文（demo 與驗收用） ----

_TEMPLATES = [
    "【售】{title} 門票一張 票號#{id} 原價{face} MEC 現在 {p5} MEC 誠可議 LINE: ticket_king88",
    "{short}票 有事不能去 {p3} MEC 出 第{id}號 私訊 IG @fast.tix 11/23 晚上場",
    "收/售 {short} No.{id} 加價兩倍 {p2}MEC 意者 line id: mis_party 剩 2 天要買要快",
    "#{short} #轉售 票券編號 {id} 1500元 面交台北車站 0912-345-678",
    "誰要{short}的票 我這有 {id} 號 一張 NT$800 dc: scalper#1234 12/24 前都可以",
    "{title} 連號兩張 #{id} #{id2} 共 {p6} MEC 不拆賣",
    "票號：{id}（鏈上可查）{title} 讓售 {p4} MEC，3 樓 B 排",
    "Selling {short} ticket, token {id}, {p4} MEC, tg @mis_resell",
    "A 區 第{id}號 {short} 限時 {p25} MEC 20 分鐘內回覆",
    "11/23 國際會議廳 {short} 票 {id} 讓 {p5} MEC 先匯款先得",
]


def sample_posts(event_id: int, n: int = 10, risk_rows: list[dict] | None = None) -> list[dict]:
    """從鏈上已發行的票券挑出 n 張，套用不同寫法產生假貼文。expected 是貼文真正指的票號。
    有風險分數時，一半挑高風險持有人的票（現實中貼轉賣文的多半是黃牛），一半平均挑選。"""
    from .indexer import connect
    _, contract, _ = connect()
    total = contract.functions.nextTokenId().call()
    rows = [t for t in contract.functions.getTickets(1, total).call() if int(t[1]) == event_id and not t[4] and not t[5]]
    mine = [int(t[0]) for t in rows]
    if not mine:
        return []
    title = event_title(event_id) or f"活動 {event_id}"
    short = title.replace("資管系", "資管")
    high = {r["nullifier"].lower() for r in (risk_rows or []) if r.get("level") == "high"}
    risky = [int(t[0]) for t in rows if ("0x" + bytes(t[3]).hex()).lower() in high][: n // 2]
    rest = [t for t in mine if t not in risky]
    step = max(1, len(rest) // max(1, n - len(risky)))
    # 高風險與一般交錯排列。不能用 zip：任一邊是空的（例如票全在高風險持有人手上）就一張都挑不到
    # （2026-11-25 測試網紅隊演練活動只有 2 張票、持有人都是人頭，範例貼文變成 0 則）
    spread = rest[::step]
    picks = []
    for i in range(max(len(risky), len(spread))):
        picks += [x[i] for x in (risky, spread) if i < len(x)]
    # 票比貼文少時，同一張票換不同寫法，湊滿 n 則（寫法輪流套用）
    picks = (picks * (n // len(picks) + 1))[:n]
    posts = []
    for i, tid in enumerate(picks):
        tpl = _TEMPLATES[i % len(_TEMPLATES)]
        id2 = mine[(mine.index(tid) + 1) % len(mine)]
        text = tpl.format(title=title, short=short, id=tid, id2=id2, face="0.01", p2="0.02", p25="0.025", p3="0.03", p4="0.04", p5="0.05", p6="0.1")
        posts.append({"text": text, "expected": tid})
    return posts


# 不該抓的貼文（反例）：kind 是要檢查的地方
#   buy／chat：不是轉賣（is_resale 要是 false）
#   face：是轉賣但用原價（倍數 1，不該建議取消）
#   fake：票號鏈上不存在；other：別場活動的票
def sample_negatives(event_id: int) -> list[dict]:
    from .indexer import connect
    _, contract, _ = connect()
    total = contract.functions.nextTokenId().call()
    rows = contract.functions.getTickets(1, total).call() if total > 1 else []
    mine = [int(t[0]) for t in rows if int(t[1]) == event_id]
    other = next((int(t[0]) for t in rows if int(t[1]) != event_id), None)
    title = event_title(event_id) or f"活動 {event_id}"
    short = title.replace("資管系", "資管")
    tid = mine[0] if mine else 1
    out = [
        {"kind": "buy", "text": f"收票 {short} 一張 原價收 有人要賣嗎 私訊 LINE: want_ticket"},
        {"kind": "face", "text": f"{title} 臨時不能去 票號 #{tid} 原價 0.01 MEC 讓 用官方轉讓"},
        {"kind": "fake", "text": f"【售】{title} 票號#{total + 1000} 0.05 MEC LINE: ticket_king88"},
        {"kind": "chat", "text": f"昨天{short}好好玩 #1 號舞台的燈光超讚 下次還要去"},
    ]
    if other is not None:
        out.append({"kind": "other", "text": f"【售】{title} 票號#{other} 0.05 MEC 私訊"})
    return out


def _negative_ok(kind: str, parsed: dict, match: dict | None) -> bool:
    if kind in ("buy", "chat"):
        return not parsed.get("is_resale")
    if kind == "face":
        return bool(parsed.get("is_resale")) and (match or {}).get("markup") == 1.0
    tickets = (match or {}).get("tickets") or []
    if kind == "fake":
        return bool(tickets) and all(not t["found"] for t in tickets)
    if kind == "other":
        return bool(tickets) and all(t["found"] and not t["sameEvent"] for t in tickets)
    return False


def evaluate(event_id: int, mode: str | None = None, price_wei: int | None = None) -> dict:
    from .store import Store
    risk_rows = Store().load(event_id)
    posts = sample_posts(event_id, risk_rows=risk_rows)
    res = {"llm_or_rules": 0, "rules": 0, "total": len(posts), "details": [], "negatives": []}
    for n in sample_negatives(event_id):
        parsed, used = parse_post(n["text"], mode=mode)
        rules = rule_parse(n["text"])
        res["negatives"].append({
            "kind": n["kind"], "text": n["text"], "method": used,
            "ok": _negative_ok(n["kind"], parsed, match_post(event_id, parsed, risk_rows, price_wei=price_wei)),
            "ok_rules": _negative_ok(n["kind"], rules, match_post(event_id, rules, risk_rows, price_wei=price_wei)),
        })
    for p in posts:
        parsed, used = parse_post(p["text"], mode=mode)
        rules = rule_parse(p["text"])
        ok = bool(parsed["ticket_ids"]) and parsed["ticket_ids"][0] == p["expected"]
        ok_rules = bool(rules["ticket_ids"]) and rules["ticket_ids"][0] == p["expected"]
        res["llm_or_rules"] += ok
        res["rules"] += ok_rules
        res["details"].append({"text": p["text"], "expected": p["expected"], "got": parsed["ticket_ids"], "method": used, "rules_got": rules["ticket_ids"]})
    return res


def main() -> None:
    ap = argparse.ArgumentParser(description="AI-6 轉賣貼文比對評估")
    ap.add_argument("--eval", type=int, metavar="EVENT_ID", required=True)
    ap.add_argument("--mode", choices=["claude-cli", "opencode", "api", "gemini", "template"], default=None)
    ap.add_argument("--price-wei", type=int, default=10**16, help="這場的票價（算加價倍數用，預設 0.01 MEC）")
    args = ap.parse_args()
    r = evaluate(args.eval, mode=args.mode, price_wei=args.price_wei)
    for d in r["details"]:
        mark = "✓" if d["got"] and d["got"][0] == d["expected"] else "✗"
        print(f"{mark} 應為 #{d['expected']}，{d['method']} 抽到 {d['got']}（只用規則：{d['rules_got']}）\n   {d['text']}")
    print(f"\n正確比對：{r['llm_or_rules']}／{r['total']}（驗收門檻 8）；只用規則：{r['rules']}／{r['total']}")
    label = {"buy": "收票（不是轉賣）", "chat": "閒聊（不是轉賣）", "face": "原價讓票（不加價）", "fake": "假票號（鏈上沒有）", "other": "別場的票"}
    print("\n不該抓的貼文：")
    for d in r["negatives"]:
        print(f"{'✓' if d['ok'] else '✗'} {label[d['kind']]}：{d['method']}{'' if d['ok_rules'] else '（只用規則會錯）'}\n   {d['text']}")
    neg = r["negatives"]
    print(f"\n反例判斷正確：{sum(d['ok'] for d in neg)}／{len(neg)}；只用規則：{sum(d['ok_rules'] for d in neg)}／{len(neg)}")


if __name__ == "__main__":
    main()
