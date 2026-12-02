"""Gemini 後端：假的 HTTP 回應驗證請求格式、金鑰位置、隱私及失敗時的模板退路。"""
import json
from types import SimpleNamespace

import pandas as pd
import pytest

from fairticket_ai import config, explain as ex, llm


@pytest.fixture
def scored():
    return pd.DataFrame([{
        "wallet": "0x" + "ab" * 20, "nullifier": "0x" + "cd" * 32,
        "level": "medium", "risk_score": 60, "cluster_size": 3,
        "top_reasons": ["funder_fanin=3"],
    }])


def fake_gemini(monkeypatch, body=None, status=200, failure=None, key="測試金鑰"):
    seen = {}

    def post(url, json=None, headers=None, timeout=None):
        seen.update(url=url, json=json, headers=headers)
        if failure:
            raise failure
        return SimpleNamespace(status_code=status, json=lambda: body)

    monkeypatch.setattr(llm.httpx, "post", post)
    monkeypatch.setattr(config, "LLM_BACKEND", "gemini")
    if key is None:
        monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    else:
        monkeypatch.setenv("GEMINI_API_KEY", key)
    return seen


def reply(text, finish="STOP"):
    return {"candidates": [{"finishReason": finish, "content": {"parts": [{"text": text}]}}]}


def test_gemini_success_request_and_privacy(monkeypatch, scored):
    payload = {"explanations": [{"id": 0, "text": "共同資金來源，請人工確認。"}]}
    seen = fake_gemini(monkeypatch, reply(json.dumps(payload, ensure_ascii=False)))
    monkeypatch.setattr(config, "GEMINI_MODEL", "測試模型")
    assert ex.explain(scored).iloc[0] == payload["explanations"][0]["text"]
    assert "測試模型:generateContent" in seen["url"]
    assert "測試金鑰" not in seen["url"] and seen["headers"]["x-goog-api-key"] == "測試金鑰"
    assert seen["json"]["generationConfig"]["responseJsonSchema"] == ex.SCHEMA
    sent = json.dumps(seen["json"], ensure_ascii=False)
    for key in ("wallet", "nullifier"):
        assert scored.iloc[0][key] not in sent


def bad_request(reason=None):
    return {"error": {"status": "INVALID_ARGUMENT", "details": [{"reason": reason}] if reason else []}}


def test_gemini_retries_without_structured_schema(monkeypatch, scored):
    payload = {"explanations": [{"id": 0, "text": "共同資金來源，請人工確認。"}]}
    answers = [(400, bad_request()), (200, reply(json.dumps(payload, ensure_ascii=False)))]
    sent = []

    def post(url, json=None, headers=None, timeout=None):
        sent.append(json)
        status, body = answers.pop(0)
        return SimpleNamespace(status_code=status, json=lambda: body)

    monkeypatch.setattr(llm.httpx, "post", post)
    monkeypatch.setenv("GEMINI_API_KEY", "測試金鑰")
    assert llm._gemini(ex.SYSTEM, ex._prompt(scored), ex.SCHEMA) == payload
    assert "responseJsonSchema" in sent[0]["generationConfig"]
    assert "responseJsonSchema" not in sent[1]["generationConfig"]
    assert '"explanations"' in sent[1]["systemInstruction"]["parts"][0]["text"]


def test_gemini_bad_key_no_retry_and_reason(monkeypatch, scored):
    seen = fake_gemini(monkeypatch, bad_request("API_KEY_INVALID"), status=400)
    with pytest.raises(llm.LLMUnavailable, match="API_KEY_INVALID"):
        llm._gemini(ex.SYSTEM, ex._prompt(scored), ex.SCHEMA)
    assert "responseJsonSchema" in seen["json"]["generationConfig"]  # 只送一次


@pytest.mark.parametrize("case", ["no_key", "http", "exception", "blocked", "max_tokens", "json", "schema", "list"])
def test_gemini_failures_fall_back(monkeypatch, scored, case):
    body = {
        "blocked": {"promptFeedback": {"blockReason": "SAFETY"}},
        "max_tokens": reply('{"explanations": []}', "MAX_TOKENS"),
        "json": reply("不是 JSON"),
        "schema": reply('{"explanations": [{"id": "0"}]}'),
        "list": reply("[]"),
    }.get(case, reply('{"explanations": []}'))
    fake_gemini(monkeypatch, body, status=429 if case == "http" else 200,
                failure=RuntimeError("假的連線失敗") if case == "exception" else None,
                key=None if case == "no_key" else "測試金鑰")
    with pytest.raises(llm.LLMUnavailable):
        llm._gemini(ex.SYSTEM, ex._prompt(scored), ex.SCHEMA)
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))
