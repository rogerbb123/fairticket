"""C-18：重新分析的冷卻時間（不連鏈、不跑模型）。"""
import pytest
from fastapi.testclient import TestClient

from fairticket_ai import api, config


@pytest.fixture
def client(monkeypatch):
    calls = []

    def load(event_id):
        calls.append(event_id)
        if event_id == 9:
            raise RuntimeError("鏈連不上")
        return object()

    class FakeStore:
        def save(self, *a):
            pass

        def load(self, event_id):
            return []

    monkeypatch.setattr(api, "require_organizer", lambda *a: None)
    monkeypatch.setattr(api, "load_event_data", load)
    monkeypatch.setattr(api.pipeline, "run_scored", lambda data, use_llm: ([], {"nodes": [], "edges": []}, None))
    monkeypatch.setattr(api, "store", FakeStore())
    api._recompute_success.clear()
    c = TestClient(api.app)  # 不用 with：不觸發啟動時的背景同步
    c.calls = calls
    return c


def test_c18_second_recompute_within_cooldown_is_rejected(client, monkeypatch):
    monkeypatch.setattr(config, "RECOMPUTE_COOLDOWN_SEC", 30)
    assert client.post("/v1/risk/1/recompute").status_code == 200
    r = client.post("/v1/risk/1/recompute")
    assert r.status_code == 429
    detail = r.json()["detail"]
    assert detail["code"] == "RATE_LIMITED"
    assert detail["message"] in ("剛分析過，請 30 秒後再試", "剛分析過，請 29 秒後再試")
    assert client.calls == [1]  # 第二次沒有重跑分析
    # 不同活動各自計時
    assert client.post("/v1/risk/2/recompute").status_code == 200


def test_c18_zero_disables_cooldown(client, monkeypatch):
    monkeypatch.setattr(config, "RECOMPUTE_COOLDOWN_SEC", 0)
    for _ in range(3):
        assert client.post("/v1/risk/1/recompute").status_code == 200
    assert client.calls == [1, 1, 1]


def test_c18_failed_analysis_does_not_start_cooldown(client, monkeypatch):
    monkeypatch.setattr(config, "RECOMPUTE_COOLDOWN_SEC", 30)
    assert client.post("/v1/risk/9/recompute").status_code == 502
    assert client.post("/v1/risk/9/recompute").status_code == 502
    assert client.calls == [9, 9]
