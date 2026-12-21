"""背景說明：全程使用離線資料、假的 LLM 與暫存儲存。"""
import copy
import json
import threading
from types import SimpleNamespace

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from fairticket_ai import api, config, explain, llm, pipeline
from fairticket_ai.simulate import generate_scenario, offline_replay
from fairticket_ai.store import Store


@pytest.fixture(scope="module")
def analysis():
    data = offline_replay(generate_scenario(seed=1), seed=1)
    return pipeline.run_scored(data, use_llm=False)


@pytest.fixture
def background(monkeypatch, tmp_path, analysis):
    threads, gates, calls = [], [], []
    real_thread = threading.Thread

    def thread(**kwargs):
        assert kwargs["daemon"] is True
        worker = real_thread(**kwargs)
        threads.append(worker)
        return worker

    def run(data, use_llm):
        assert use_llm is False
        calls.append(data)
        return copy.deepcopy(analysis)

    def response(text="由同一錢包注資，群組成員幾乎同時登記。", error=None):
        gate, start = threading.Event(), threading.Event()
        gates.append(gate)
        return gate, start, text, error

    replies = []

    def call_json(system, prompt, schema, **kwargs):
        gate, start, text, error = replies.pop(0)
        start.set()
        assert gate.wait(10), "測試未釋放 LLM"
        if error:
            raise error
        payload = json.loads(prompt.split("\n\n", 1)[1])
        return {"explanations": [{"id": r["id"], "text": text} for r in payload]}

    monkeypatch.setattr(config, "LLM_BACKEND", "api")
    monkeypatch.setattr(config, "RECOMPUTE_COOLDOWN_SEC", 0)
    monkeypatch.setattr(api, "require_organizer", lambda *a: None)
    monkeypatch.setattr(api, "load_event_data", lambda event_id: event_id)
    monkeypatch.setattr(api.pipeline, "run_scored", run)
    monkeypatch.setattr(api, "store", Store("測試部署", tmp_path))
    monkeypatch.setattr(api, "threading", SimpleNamespace(Thread=thread, Lock=threading.Lock))
    monkeypatch.setattr(llm, "call_json", call_json)
    monkeypatch.setattr(api, "_explaining", {})
    monkeypatch.setattr(api, "_recompute_success", {})
    client = TestClient(api.app)

    def enqueue(**kwargs):
        reply = response(**kwargs)
        replies.append(reply)
        return reply[:2]

    def finish(index):
        gates[index].set()
        threads[index].join(10)
        assert not threads[index].is_alive()

    yield SimpleNamespace(client=client, enqueue=enqueue, finish=finish, calls=calls, threads=threads)
    for gate in gates:
        gate.set()
    for worker in threads:
        worker.join(10)
        assert not worker.is_alive()
    client.close()


def test_recompute_returns_templates_before_llm_and_get_updates(background):
    b = background
    _, entered = b.enqueue()
    result = b.client.post("/v1/risk/1/recompute").json()
    assert entered.wait(2)
    assert result["explaining"] is True
    assert b.threads[0].is_alive()
    before = result["accounts"]
    assert any(r["level"] in ("high", "medium") and r["explanation"] for r in before)
    assert b.client.get("/v1/risk/1").json()["accounts"] == before
    assert b.client.get("/v1/risk/1").json()["explaining"] is True
    target = next(r for r in before if r["level"] in ("high", "medium"))
    assert b.client.post("/v1/risk/1/review", json={"nullifier": target["nullifier"]}).status_code == 200
    b.finish(0)
    after = b.client.get("/v1/risk/1").json()
    assert after["explaining"] is False
    for old, new in zip(before, after["accounts"]):
        expected = dict(old)
        if old["level"] in ("high", "medium"):
            expected["explanation"] = "由同一錢包注資，群組成員幾乎同時登記。"
        if old["nullifier"] == target["nullifier"]:
            expected["reviewed"] = True
        assert new == expected
    assert b.calls == [1]  # 背景不重跑特徵與計分


@pytest.mark.parametrize("old_finishes_first", [True, False])
def test_stale_background_cannot_overwrite_or_clear_new_job(background, old_finishes_first):
    b = background
    _, entered = b.enqueue(text="舊分析說明。")
    first = b.client.post("/v1/risk/1/recompute").json()
    assert entered.wait(2)
    _, entered = b.enqueue(text="新分析說明。")
    second = b.client.post("/v1/risk/1/recompute").json()
    assert entered.wait(2)
    assert first["accounts"][0]["computed_at"] != second["accounts"][0]["computed_at"]
    if old_finishes_first:
        b.finish(0)
        pending = b.client.get("/v1/risk/1").json()
        assert pending["explaining"] is True
        assert pending["accounts"] == second["accounts"]
        b.finish(1)
    else:
        b.finish(1)
        b.finish(0)
    final = b.client.get("/v1/risk/1").json()
    assert final["explaining"] is False
    assert all(r["explanation"] == ("新分析說明。" if r["level"] in ("medium", "high") else "")
               for r in final["accounts"])


@pytest.mark.parametrize("reply", [
    {"error": llm.LLMUnavailable("測試失敗")},
    {"text": "字" * 51},
    {"text": " "},
    {"error": RuntimeError("未預期錯誤")},
])
def test_background_failure_or_invalid_text_keeps_templates(background, reply):
    b = background
    b.enqueue(**reply)
    before = b.client.post("/v1/risk/1/recompute").json()
    b.finish(0)
    after = b.client.get("/v1/risk/1").json()
    assert after["accounts"] == before["accounts"]
    assert after["explaining"] is False


@pytest.mark.parametrize("mode,levels", [("template", None), ("api", "empty"), ("api", "low")])
def test_no_background_for_template_or_no_flagged_accounts(background, monkeypatch, analysis, mode, levels):
    b = background
    monkeypatch.setattr(config, "LLM_BACKEND", mode)
    if levels:
        rows = [] if levels == "empty" else [r for r in copy.deepcopy(analysis[0]) if r["level"] == "low"]
        monkeypatch.setattr(api.pipeline, "run_scored",
                            lambda data, use_llm: (rows, {"nodes": [], "edges": []}, pd.DataFrame()))
    result = b.client.post("/v1/risk/1/recompute").json()
    assert result["explaining"] is False
    assert b.client.get("/v1/risk/1").json()["explaining"] is False
    assert b.threads == []


def test_payload_uses_shared_plain_facts_without_identifiers():
    row = pd.Series({
        "nullifier": "秘密匿名代號", "wallet": "0x秘密地址", "risk_score": 60, "cluster_size": 16,
        "top_reasons": ["reg_delay_sec=691", "funder_fanin=16", "wallet_age_hr=0.5"],
    })
    payload = explain._payload(pd.DataFrame([row]))
    assert payload[0]["可疑特徵"] == [
        "開放 12 分鐘內就登記", "與其他 15 個帳號由同一錢包注資", "錢包建立不到 1 小時",
    ]
    assert explain.template_explanation(row) == "開放 12 分鐘內就登記，與其他 15 個帳號由同一錢包注資，錢包建立不到 1 小時。"
    prompt = explain._prompt(pd.DataFrame([row]))
    for forbidden in ("reg_delay_sec", "funder_fanin", "wallet_age_hr", "691", row["wallet"], row["nullifier"]):
        assert forbidden not in prompt
    assert "不要改動數字" in explain.SYSTEM
    assert "不要用「才」" in explain.SYSTEM


def test_background_start_failure_keeps_saved_result(background, monkeypatch):
    def unavailable(**kwargs):
        raise RuntimeError("執行緒無法啟動")
    monkeypatch.setattr(api, "threading", SimpleNamespace(Thread=unavailable, Lock=threading.Lock))
    result = background.client.post("/v1/risk/1/recompute")
    assert result.status_code == 200
    assert result.json()["explaining"] is False
    assert background.client.get("/v1/risk/1").json()["accounts"] == result.json()["accounts"]
    assert 1 in api._recompute_success


def test_new_template_analysis_discards_pending_llm(background, monkeypatch):
    b = background
    _, entered = b.enqueue(text="舊分析說明。")
    assert b.client.post("/v1/risk/1/recompute").json()["explaining"] is True
    assert entered.wait(2)
    monkeypatch.setattr(config, "LLM_BACKEND", "template")
    result = b.client.post("/v1/risk/1/recompute").json()
    assert result["explaining"] is False
    b.finish(0)
    after = b.client.get("/v1/risk/1").json()
    assert after["accounts"] == result["accounts"]
    assert after["explaining"] is False
