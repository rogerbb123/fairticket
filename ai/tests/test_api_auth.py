"""紅隊總表 G-6、G-9：風險分數只給該場主辦方（錢包簽章，綁定部署與操作），不連鏈。"""
import time

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi.testclient import TestClient

from fairticket_ai import api

ORGANIZER = Account.from_key("0x" + "11" * 32)
STRANGER = Account.from_key("0x" + "22" * 32)


DEPLOYMENT = "400:0xreal:abcd1234"


class FakeStore:
    deployment_id = DEPLOYMENT
    sb = None

    def load(self, event_id):
        return [{"wallet": "0xabc", "riskScore": 90}]

    def load_graph(self, event_id):
        return None


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(api, "get_event_params", lambda eid: {"organizer": ORGANIZER.address})
    monkeypatch.setattr(api, "store", FakeStore())
    return TestClient(api.app)  # 不用 with：不觸發啟動時的背景同步


def headers(acct, event_id=1, ts=None, address=None, operation="view", deployment=DEPLOYMENT):
    ts = int(time.time()) if ts is None else ts
    sig = acct.sign_message(encode_defunct(text=api.admin_message(event_id, ts, operation, deployment))).signature.hex()
    return {"x-ft-address": address or acct.address, "x-ft-timestamp": str(ts), "x-ft-signature": sig}


def test_organizer_can_read(client):
    r = client.get("/v1/risk/1", headers=headers(ORGANIZER))
    assert r.status_code == 200 and r.json()["accounts"]


def test_no_signature_is_rejected(client):
    assert client.get("/v1/risk/1").status_code == 401


def test_other_wallet_gets_403(client):
    r = client.get("/v1/risk/1", headers=headers(STRANGER))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "NOT_ORGANIZER"


def test_claiming_organizer_address_with_own_signature_is_rejected(client):
    # 冒充：地址填主辦方，簽章是自己的
    r = client.get("/v1/risk/1", headers=headers(STRANGER, address=ORGANIZER.address))
    assert r.status_code == 401


def test_signature_for_another_event_is_rejected(client):
    # 拿第 2 場的簽章來看第 1 場
    h = headers(ORGANIZER, event_id=2)
    r = client.get("/v1/risk/1", headers=h)
    assert r.status_code == 401


def test_old_signature_is_rejected(client):
    r = client.get("/v1/risk/1", headers=headers(ORGANIZER, ts=int(time.time()) - 24 * 3600))
    assert r.status_code == 401 and r.json()["detail"]["code"] == "AUTH_EXPIRED"


def test_signature_from_another_deployment_is_rejected(client):
    # G-9：體驗模式（另一份部署）同編號活動的簽章，不能拿來看真實模式的分數
    r = client.get("/v1/risk/1", headers=headers(ORGANIZER, deployment="400:0xdemo:99999999"))
    assert r.status_code == 401


def test_signature_for_another_operation_is_rejected(client):
    # G-9：「標記已審查」或「貼文比對」的簽章不能拿來讀分數
    for op in ("review", "post-check", "recompute"):
        assert client.get("/v1/risk/1", headers=headers(ORGANIZER, operation=op)).status_code == 401


def test_health_reports_deployment(client):
    assert client.get("/v1/health").json()["deployment"] == DEPLOYMENT
