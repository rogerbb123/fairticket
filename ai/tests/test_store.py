"""C-9：部署隔離與備份退路，全程使用暫存檔案及假資料庫。"""
import hashlib
from types import SimpleNamespace

import pytest

from fairticket_ai import store as module


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.setattr(module, "SUPABASE_URL", "")
    monkeypatch.setattr(module, "SUPABASE_KEY", "")


def rows():
    return [{"nullifier": "anonymous", "riskScore": 50, "level": "medium",
             "clusterId": 1, "topReasons": [], "explanation": ""}]


class FakeDB:
    def __init__(self, fail=False):
        self.rows = []
        self.fail = fail

    def table(self, name):
        db = self

        class Query:
            def __init__(self):
                self.filters = {}
                self.action = "select"

            def select(self, fields):
                assert fields == "nullifier,reviewed"
                return self

            def eq(self, key, value):
                self.filters[key] = value
                return self

            def upsert(self, payload, on_conflict):
                assert on_conflict == "deployment,event_id,nullifier"
                self.action, self.payload = "upsert", payload
                return self

            def update(self, payload):
                self.action, self.payload = "update", payload
                return self

            def insert(self, payload):
                self.action, self.payload = "insert", [payload]
                return self

            def execute(self):
                if db.fail:
                    raise RuntimeError("C-9：假資料庫尚未升級")
                matching = [r for r in db.rows if all(r.get(k) == v for k, v in self.filters.items())]
                if self.action == "update":
                    for r in matching:
                        r.update(self.payload)
                elif self.action in ("upsert", "insert"):
                    for r in self.payload:
                        assert "deployment" in r
                        assert "wallet" not in r and "features" not in r
                        db.rows[:] = [old for old in db.rows if not (
                            self.action == "upsert" and all(old.get(k) == r[k] for k in ("deployment", "event_id", "nullifier")))]
                        db.rows.append(dict(r))
                else:
                    assert self.filters.keys() == {"deployment", "event_id"}
                return SimpleNamespace(data=matching)

        return Query()


def test_c9_deployments_restart_review_and_legacy(tmp_path):
    a, b = (module.Store(d, tmp_path) for d in ("A", "B"))
    (tmp_path / "risk-1.json").write_text('[{"nullifier":"legacy"}]')
    a.save(1, rows(), {"nodes": ["A"], "edges": []})
    a.save_post(1, {"text": "票", "parsed": {}, "match": {}})
    assert b.load(1) == []
    assert b.load_graph(1) == {"nodes": [], "edges": []}
    assert b.list_posts(1) == []
    restarted = module.Store("A", tmp_path)
    assert restarted.load(1) == a.load(1)
    assert restarted.load_graph(1) == a.load_graph(1)
    assert restarted.list_posts(1) == a.list_posts(1)
    b.save(1, rows(), {})
    assert a.mark_reviewed(1, "anonymous", True)
    assert not b.load(1)[0]["reviewed"]
    assert not b.mark_reviewed(2, "anonymous", True)
    tag = hashlib.sha256(b"A").hexdigest()[:8]
    for kind in ("risk", "graph", "posts"):
        assert (tmp_path / f"{kind}-{tag}-1.json").exists()
    assert (tmp_path / "risk-1.json").exists()


def test_c9_backup_review_recovery_and_local_precedence(tmp_path):
    db = FakeDB()
    a, b = (module.Store(d, tmp_path) for d in ("A", "B"))
    a.sb = b.sb = db
    for s in (a, b):
        s.save(1, rows(), {})
    a.mark_reviewed(1, "anonymous", True)
    assert not next(r for r in db.rows if r["deployment"] == "B")["reviewed"]
    a._local(1, "risk").unlink()
    assert a.load(1) == []
    a.save(1, rows(), {})
    assert a.load(1)[0]["reviewed"]
    next(r for r in db.rows if r["deployment"] == "A")["reviewed"] = False
    a.save(1, rows(), {})
    assert a.load(1)[0]["reviewed"]
    a.save_post(1, {"text": "票", "parsed": {}, "match": {}})
    assert db.rows[-1]["deployment"] == "A"


def test_c9_old_schema_warns_once_and_keeps_local(tmp_path, caplog):
    s = module.Store("A", tmp_path)
    s.sb = FakeDB(fail=True)
    s.save(1, rows(), {})
    assert s.mark_reviewed(1, "anonymous", True)
    s.save_post(1, {"text": "票", "parsed": {}, "match": {}})
    assert s.load(1)[0]["reviewed"]
    assert len(s.list_posts(1)) == 1
    assert sum("C-9" in r.message for r in caplog.records) == 1


@pytest.mark.parametrize("deployment,expected", [
    ({"deploymentId": "exact", "address": "0xABC"}, "exact"),
    ({"address": "0xABC"}, "localhost:0xabc"),
    ({}, "localhost:"),
])
def test_c9_default_deployment(monkeypatch, tmp_path, deployment, expected):
    monkeypatch.setattr(module, "load_deployment", lambda: deployment)
    monkeypatch.setattr(module, "NETWORK", "localhost")
    monkeypatch.delenv("CONTRACT_ADDRESS", raising=False)
    assert module.Store(data_dir=tmp_path).deployment_id == expected


def test_c9_missing_deployment_file(monkeypatch, tmp_path):
    def missing():
        raise FileNotFoundError()
    monkeypatch.setattr(module, "load_deployment", missing)
    monkeypatch.setattr(module, "NETWORK", "metestnet")
    monkeypatch.setenv("CONTRACT_ADDRESS", "0xABC")
    assert module.Store(data_dir=tmp_path).deployment_id == "metestnet:0xabc"


def test_explanations_update_only_current_analysis_and_preserve_review(tmp_path):
    db = FakeDB()
    a, b = (module.Store(d, tmp_path) for d in ("A", "B"))
    a.sb = b.sb = db
    for s in (a, b):
        s.save(1, rows(), {"nodes": ["保留"], "edges": []})
    old = a.load(1)[0]["computed_at"]
    a.save(1, rows(), {"nodes": ["保留"], "edges": []})
    a.mark_reviewed(1, "anonymous", True)
    current = a.load(1)
    assert not a.update_explanations(1, {"anonymous": "舊說明"}, old)
    assert a.load(1) == current
    assert a.update_explanations(1, {"anonymous": "新說明", "不存在": "忽略"}, current[0]["computed_at"])
    expected = [{**current[0], "explanation": "新說明"}]
    assert a.load(1) == expected
    assert a.load_graph(1) == {"nodes": ["保留"], "edges": []}
    assert b.load(1)[0]["explanation"] == ""
    assert next(r for r in db.rows if r["deployment"] == "A")["explanation"] == "新說明"
    assert next(r for r in db.rows if r["deployment"] == "A")["reviewed"] is True
    assert next(r for r in db.rows if r["deployment"] == "B")["explanation"] == ""


def test_explanations_backup_failure_keeps_local(tmp_path, caplog):
    s = module.Store("A", tmp_path)
    s.save(1, rows(), {})
    stamp = s.load(1)[0]["computed_at"]
    s.sb = FakeDB(fail=True)
    assert s.update_explanations(1, {"anonymous": "本機說明"}, stamp)
    assert s.update_explanations(1, {"anonymous": "第二次說明"}, stamp)
    assert s.load(1)[0]["explanation"] == "第二次說明"
    assert sum("C-9" in r.message for r in caplog.records) == 1
