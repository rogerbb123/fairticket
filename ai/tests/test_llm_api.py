"""C-17：假的 Anthropic 串流驗證設定、隱私及失敗時的模板退路。"""
from contextlib import contextmanager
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


def fake_anthropic(monkeypatch, response=None, failure=None):
    seen = {}

    @contextmanager
    def stream(**kwargs):
        seen.update(kwargs)
        if failure:
            raise failure
        yield SimpleNamespace(get_final_message=lambda: response)

    client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(stream=stream)))
    monkeypatch.setattr(llm.anthropic, "Anthropic", lambda: client)
    monkeypatch.setattr(config, "LLM_BACKEND", "api")
    return seen


def response(text, reason="end_turn"):
    return SimpleNamespace(stop_reason=reason, content=[SimpleNamespace(type="text", text=text)])


def test_c17_api_success_model_privacy_and_dict(monkeypatch, scored):
    payload = {"explanations": [{"id": 0, "text": "共同資金來源，請人工確認。"}]}
    seen = fake_anthropic(monkeypatch, response(json.dumps(payload)))
    monkeypatch.setattr(config, "ANTHROPIC_MODEL", "測試指定模型")
    assert llm._api(ex.SYSTEM, ex._prompt(scored), ex.SCHEMA) == payload
    assert ex.explain(scored).iloc[0] == payload["explanations"][0]["text"]
    assert seen["model"] == "測試指定模型"
    assert seen["output_config"]["format"]["schema"] == ex.SCHEMA
    sent = seen["system"] + json.dumps(seen["messages"], ensure_ascii=False)
    for key in ("wallet", "nullifier"):
        assert scored.iloc[0][key] not in sent


@pytest.mark.parametrize("case", ["refusal", "exception", "json", "empty", "list", "constructor"])
def test_c17_api_failures_fall_back(monkeypatch, scored, case):
    resp = response('{"explanations": []}')
    if case == "refusal":
        resp.stop_reason = "refusal"
    elif case in ("json", "empty", "list"):
        resp = response({"json": "不是 JSON", "empty": "", "list": "[]"}[case])
    fake_anthropic(monkeypatch, resp, RuntimeError("C-17：假的串流失敗") if case == "exception" else None)
    if case == "constructor":
        def broken():
            raise RuntimeError("C-17：假的建構失敗")
        monkeypatch.setattr(llm.anthropic, "Anthropic", broken)
    with pytest.raises(llm.LLMUnavailable):
        llm._api(ex.SYSTEM, ex._prompt(scored), ex.SCHEMA)
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))
