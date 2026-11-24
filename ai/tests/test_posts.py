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


def _fake_chain(monkeypatch, tickets):
    """假的合約：getTickets 回傳 (tokenId, eventId, owner, holder, used, inPool, …)"""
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
            return Call(tickets)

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
