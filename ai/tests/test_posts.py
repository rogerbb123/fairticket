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
