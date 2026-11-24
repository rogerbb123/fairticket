"""C-17、C-18、C-22：測試一律離線，不讀 .env 或連真正的資料庫／模型。"""
import os
import socket

import pytest

# 必須在測試模組匯入 config／api 之前設定，避免初始化真正的 Supabase。
os.environ["PYTHON_DOTENV_DISABLED"] = "1"
os.environ["SUPABASE_URL"] = ""
os.environ["SUPABASE_SECRET_KEY"] = ""
os.environ["AI_BACKGROUND_SYNC"] = "off"
os.environ["LLM_BACKEND"] = "template"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    original_connect = socket.socket.connect

    def connect(sock, address):
        # Windows 的 asyncio 事件迴圈建立時會以 127.0.0.1 自己連自己（socketpair 備援），只放行本機迴路
        if sock.family in (socket.AF_INET, socket.AF_INET6) and address[0] not in ("127.0.0.1", "::1"):
            raise AssertionError("C-17、C-18、C-22：測試禁止連網")
        return original_connect(sock, address)

    def forbidden(*args, **kwargs):
        raise AssertionError("C-17、C-18、C-22：測試禁止連網")

    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
