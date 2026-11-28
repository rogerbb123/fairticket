"""AI-6：轉賣貼文的規則解析（LLM 不可用時的備援）。"""
from fairticket_ai.posts import rule_parse


def test_contact_handle_is_not_a_ticket_number():
    # Discord 帳號「scalper#1234」的數字不是票號（2026-11-12 截圖檢查發現）
    text = "誰要資管迎新晚會的票 我這有 26 號 一張 NT$800 dc: scalper#1234 12/24 前都可以"
    assert rule_parse(text)["ticket_ids"] == [26]
    assert rule_parse("票號#7 可議 dc: abc#9999")["ticket_ids"] == [7]


def test_hash_ticket_numbers_still_recognised():
    assert rule_parse("【售】迎新晚會 門票一張 票號#12 加價 0.05 MEC")["ticket_ids"] == [12]
    assert rule_parse("迎新晚會 連號兩張 #5 #6 共 0.06 MEC 不拆賣")["ticket_ids"] == [5, 6]
    assert rule_parse("#資管迎新 #轉售 票券編號 31 1500元")["ticket_ids"] == [31]


def _fake_chain(monkeypatch, tickets, by_range=False):
    """假的合約：getTickets 回傳 (tokenId, eventId, owner, holder, used, inPool, …)。
    by_range=True 時照合約的行為只回傳 [a, b) 範圍內的票（match_post 一次查一張）"""
    from fairticket_ai import indexer, posts

    class Call:
        def __init__(self, v):
            self.v = v

        def call(self):
            return self.v

    class Functions:
        def nextTokenId(self):
            return Call(len(tickets) + 1)

        def getTickets(self, a, b):
            return Call([t for t in tickets if a <= t[0] < b] if by_range else tickets)

    class Contract:
        functions = Functions()

    monkeypatch.setattr(indexer, "connect", lambda: (None, Contract(), None))
    monkeypatch.setattr(posts, "event_title", lambda eid: "紅隊演練")


def test_sample_posts_when_every_holder_is_high_risk(monkeypatch):
    # 2026-11-25 測試網紅隊演練：活動只有 2 張票、持有人都是高風險人頭，原本 zip 交錯會挑出 0 則
    from fairticket_ai.posts import sample_posts

    holder = lambda k: bytes([k]) * 32
    tickets = [(23, 6, "0xa", holder(1), False, False), (24, 6, "0xb", holder(2), False, False), (25, 7, "0xc", holder(3), False, False)]
    _fake_chain(monkeypatch, tickets)
    risk = [{"nullifier": "0x" + holder(k).hex(), "level": "high"} for k in (1, 2)]
    out = sample_posts(6, n=10, risk_rows=risk)
    assert len(out) == 10
    assert {p["expected"] for p in out} == {23, 24}
    assert len({p["text"] for p in out}) == 10  # 同一張票換不同寫法


def test_sample_posts_without_risk_rows(monkeypatch):
    from fairticket_ai.posts import sample_posts

    tickets = [(i, 1, "0xa", bytes([i]) * 32, False, False) for i in range(1, 31)]
    _fake_chain(monkeypatch, tickets)
    out = sample_posts(1, n=10)
    assert len(out) == 10 and len({p["expected"] for p in out}) == 10


# ---- 不該抓的貼文（2026-11-28 規劃審查）：想買票的貼文含「賣」字，原本會被判成轉賣 ----

def test_buying_posts_are_not_resale():
    from fairticket_ai.posts import rule_parse
    assert not rule_parse("收票 迎新晚會 一張 原價收 有人要賣嗎 私訊")["is_resale"]
    assert not rule_parse("徵票！迎新晚會 有沒有人要賣 #3 那排的也可以")["is_resale"]
    assert not rule_parse("想買迎新晚會的票 0.01 MEC 票號不限")["is_resale"]
    assert not rule_parse("昨天迎新晚會好好玩 #1 號舞台的燈光超讚")["is_resale"]


def test_selling_posts_still_resale():
    from fairticket_ai.posts import rule_parse
    assert rule_parse("收/售 迎新 No.12 加價兩倍 0.02MEC")["is_resale"]  # 收、售同時寫
    assert rule_parse("誰要迎新的票 我這有 26 號 一張 NT$800")["is_resale"]
    assert rule_parse("A 區 第12號 迎新 限時 0.025 MEC 20 分鐘內回覆")["is_resale"]  # 票號＋開價
    assert rule_parse("迎新晚會 臨時不能去 票號 #7 原價 0.01 MEC 讓")["is_resale"]


def test_every_sample_template_reads_as_resale_by_rules(monkeypatch):
    # 範例轉賣貼文都要被判成轉賣，比對結果才會出現「取消這張票」
    from fairticket_ai.posts import rule_parse, sample_posts
    tickets = [(i, 1, "0xa", bytes([i]) * 32, False, False) for i in range(1, 31)]
    _fake_chain(monkeypatch, tickets)
    for p in sample_posts(1, n=10):
        assert rule_parse(p["text"])["is_resale"], p["text"]


# ---- 比對鏈上票券（match_post）的每個分支 ----

def _match(monkeypatch, parsed, tickets, risk=(), price_wei=10**16):
    from fairticket_ai.posts import match_post
    _fake_chain(monkeypatch, tickets, by_range=True)
    return match_post(1, {"event_name": "", "currency": "", "price": None, **parsed}, list(risk), price_wei=price_wei)


H = lambda k: bytes([k]) * 32  # noqa: E731


def test_match_ticket_not_on_chain(monkeypatch):
    m = _match(monkeypatch, {"ticket_ids": [99]}, [(1, 1, "0xa", H(1), False, False)])
    assert m["tickets"] == [{"tokenId": 99, "found": False}] and m["tokenId"] is None


def test_match_ticket_of_other_event(monkeypatch):
    m = _match(monkeypatch, {"ticket_ids": [5]}, [(5, 3, "0xa", H(1), False, False)],
               risk=[{"nullifier": "0x" + H(1).hex(), "riskScore": 90, "level": "high"}])
    t = m["tickets"][0]
    assert t["found"] and not t["sameEvent"] and t["risk"] is None and m["tokenId"] is None  # 別場的分數不能拿來用


def test_match_high_risk_holder_and_markup(monkeypatch):
    risk = [{"nullifier": "0x" + H(2).hex(), "riskScore": 88, "level": "high", "explanation": "同一錢包注資"}]
    m = _match(monkeypatch, {"ticket_ids": [7], "price": 0.05, "currency": "MEC"}, [(7, 1, "0xb", H(2), False, False)], risk=risk)
    t = m["tickets"][0]
    assert m["tokenId"] == 7 and t["sameEvent"] and t["risk"]["level"] == "high" and t["risk"]["score"] == 88
    assert t["holderPrefix"] == "0x" + H(2).hex()[:8]  # 只給匿名代號前 8 碼
    assert m["markup"] == 5.0


def test_match_used_and_pool_tickets(monkeypatch):
    m = _match(monkeypatch, {"ticket_ids": [3, 4]}, [(3, 1, "0xa", H(1), True, False), (4, 1, "0xb", H(3), False, True)])
    assert m["tickets"][0]["used"] and not m["tickets"][0]["inPool"]
    assert m["tickets"][1]["inPool"] and not m["tickets"][1]["used"]
    assert m["tokenId"] == 3  # 第一張同場的票


def test_match_face_value_and_twd_price(monkeypatch):
    tickets = [(7, 1, "0xb", H(2), False, False)]
    assert _match(monkeypatch, {"ticket_ids": [7], "price": 0.01, "currency": "MEC"}, tickets)["markup"] == 1.0
    assert "markup" not in _match(monkeypatch, {"ticket_ids": [7], "price": 1500, "currency": "TWD"}, tickets)  # 新台幣無法和 MEC 原價比


def test_evaluate_negatives_with_rules(monkeypatch):
    # 反例：收票、原價讓票、假票號、閒聊、別場的票；只用規則也要全部判斷正確
    from fairticket_ai import posts, store
    tickets = [(i, 1, "0xa", H(i), False, False) for i in range(1, 13)] + [(13, 2, "0xc", H(13), False, False)]
    _fake_chain(monkeypatch, tickets, by_range=True)
    monkeypatch.setattr(store.Store, "load", lambda self, eid: [])
    monkeypatch.setattr(store.Store, "__init__", lambda self: None)
    neg = posts.sample_negatives(1)
    assert {n["kind"] for n in neg} == {"buy", "face", "fake", "chat", "other"}
    r = posts.evaluate(1, mode="template", price_wei=10**16)
    assert all(d["ok"] and d["ok_rules"] for d in r["negatives"]), r["negatives"]


def test_asking_price_not_face_value():
    # 「原價 X 現在 Y」取開價 Y；只寫原價時就是原價
    from fairticket_ai.posts import rule_parse
    assert rule_parse("【售】迎新晚會 票號#3 原價0.01 MEC 現在 0.05 MEC 誠可議")["price"] == 0.05
    assert rule_parse("迎新晚會 票號 #1 原價 0.01 MEC 讓")["price"] == 0.01
    assert rule_parse("迎新 #5 0.03 MEC 出")["price"] == 0.03


def test_every_sample_template_has_asking_price_above_face(monkeypatch):
    # 範例轉賣貼文用 MEC 開價的都要高於原價 0.01，否則會被當成原價讓票、不出現取消按鈕
    from fairticket_ai.posts import rule_parse, sample_posts
    tickets = [(i, 1, "0xa", bytes([i]) * 32, False, False) for i in range(1, 31)]
    _fake_chain(monkeypatch, tickets)
    for p in sample_posts(1, n=10):
        r = rule_parse(p["text"])
        if r["currency"] == "MEC":
            assert r["price"] > 0.01, p["text"]
