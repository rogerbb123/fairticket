"""C-22：只用假的 subprocess，絕不執行已安裝的 OpenCode 或模型。"""
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pandas as pd
import pytest

from fairticket_ai import config, explain as ex, llm, posts


PAYLOAD = {"explanations": [{"id": 0, "text": "請人工確認共同資金來源。"}]}


def stream(text=None, events=None):
    events = events if events is not None else [
        {"type": "step_start", "part": {}},
        {"type": "text", "part": {"type": "text", "text": text or json.dumps(PAYLOAD)}},
        {"type": "step_finish", "part": {"reason": "stop"}},
    ]
    return "\n".join(json.dumps(x) for x in events).encode()


@pytest.fixture
def fake(monkeypatch, tmp_path):
    exe = tmp_path / "fake-opencode"
    exe.write_text("C-22：此檔案永遠不執行", encoding="utf-8")
    monkeypatch.setattr(config, "OPENCODE_CLI_PATH", str(exe))
    monkeypatch.setattr(config, "OPENCODE_MODEL", "fake/model")
    monkeypatch.setattr(config, "LLM_BACKEND", "opencode")
    seen = {}

    def run(command, **kwargs):
        seen.update(command=command, **kwargs)
        # 設定檔含中文提示詞、以 UTF-8 寫入；不指定編碼時 Windows 會用 cp950 讀而失敗
        seen["config"] = json.loads(Path(kwargs["env"]["OPENCODE_CONFIG"]).read_text(encoding="utf-8"))
        seen["empty_cwd"] = not list(kwargs["cwd"].iterdir())
        if seen.get("failure"):
            raise seen["failure"]
        return SimpleNamespace(returncode=seen.get("returncode", 0), stdout=seen.get("stdout", stream()), stderr=b"")

    monkeypatch.setattr(llm.subprocess, "run", run)
    return seen


@pytest.fixture
def scored():
    return pd.DataFrame([{"wallet": "0x" + "ab" * 20, "nullifier": "0x" + "cd" * 32,
                          "level": "medium", "risk_score": 60, "cluster_size": 3,
                          "top_reasons": ["funder_fanin=3"]}])


def test_c22_command_isolation_privacy_cleanup(fake, monkeypatch, scored):
    for key in ("OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_SERVER",
                "NODE_OPTIONS", "SUPABASE_SECRET_KEY", "KEEPER_KEY"):
        monkeypatch.setenv(key, "不可繼承")
    assert llm.backend() == "opencode"
    assert ex.explain(scored).iloc[0] == PAYLOAD["explanations"][0]["text"]
    args, env, settings = fake["command"], fake["env"], fake["config"]
    for flag, value in (("--model", "fake/model"), ("--agent", llm.OPENCODE_AGENT), ("--format", "json")):
        assert args[args.index(flag) + 1] == value
    assert "--pure" in args and "--auto" not in args and args[-2] == "--"
    assert fake["empty_cwd"]
    assert fake["timeout"] == config.CLAUDE_CLI_TIMEOUT_SEC
    assert fake["stdin"] == subprocess.DEVNULL
    assert not any(v == "不可繼承" for v in env.values())
    root = fake["cwd"].parent
    for key in ("HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
                "XDG_RUNTIME_DIR", "APPDATA", "LOCALAPPDATA", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"):
        assert Path(env[key]).is_relative_to(root)
    assert env["OPENCODE_DB"] == ":memory:"
    assert not root.exists()
    agent = settings["agent"][llm.OPENCODE_AGENT]
    assert agent["permission"] == settings["permission"] == "deny"
    assert settings["mcp"] == {} and settings["plugin"] == settings["instructions"] == []
    assert settings["share"] == "disabled" and settings["enabled_providers"] == ["fake"]
    assert "provider" not in settings  # 不是 opencode-go：不寫任何金鑰設定
    assert ex.SYSTEM in agent["prompt"] and json.dumps(ex.SCHEMA, ensure_ascii=False) in agent["prompt"]
    for key in ("wallet", "nullifier"):
        assert scored.iloc[0][key] not in args[-1] + agent["prompt"]


def test_c22_opencode_go_key_is_referenced_not_written(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "OPENCODE_MODEL", "opencode-go/some-model")
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "sk-假的金鑰")
    settings = llm.opencode_config("系統提示", {"type": "object"})
    assert settings["enabled_providers"] == ["opencode-go"]
    assert settings["provider"]["opencode-go"]["options"]["apiKey"] == "{env:OPENCODE_GO_API_KEY}"
    assert "sk-假的金鑰" not in json.dumps(settings, ensure_ascii=False)  # 金鑰不進設定檔
    assert llm.opencode_env(tmp_path)["OPENCODE_GO_API_KEY"] == "sk-假的金鑰"  # 只經由子程序環境變數
    monkeypatch.delenv("OPENCODE_GO_API_KEY")
    assert "provider" not in llm.opencode_config("系統提示", {"type": "object"})


@pytest.mark.parametrize("fence", [False, True])
def test_c22_last_assistant_text_and_fences(fence):
    text = json.dumps(PAYLOAD)
    if fence:
        text = "```json\n" + text + "\n```"
    stdout = stream(events=[{"type": "text", "part": {"text": "先前內容"}},
                            {"type": "text", "part": {"text": text}}])
    assert llm.parse_opencode_output(stdout, ex.SCHEMA) == PAYLOAD


@pytest.mark.parametrize("text", ["不是 JSON", "{}", "[]", '{"explanations": "錯誤"}',
    '{"explanations": [{"id": true, "text": "說明"}]}',
    '{"explanations": [{"id": 0, "text": 123}]}',
    '{"explanations": [{"id": 0}]}', '{"explanations": [], "extra": 1}'])
def test_c22_bad_response_falls_back(fake, scored, text):
    fake["stdout"] = stream(text)
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))
    assert not fake["cwd"].parent.exists()


@pytest.mark.parametrize("event", [
    {"type": "tool_use", "part": {}}, {"type": "error", "error": "失敗"},
    {"type": "step_finish", "part": {"reason": "length"}},
    {"type": "text", "part": {"type": "tool", "text": "{}"}},
])
def test_c22_error_and_tool_events_rejected(event):
    with pytest.raises(llm.LLMUnavailable):
        llm.parse_opencode_output(stream(events=[event]), ex.SCHEMA)


@pytest.mark.parametrize("failure", [OSError("C-22：假的啟動失敗"), subprocess.TimeoutExpired("假的指令", 1)])
def test_c22_process_failure_cleanup(fake, scored, failure):
    fake["failure"] = failure
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))
    assert not fake["cwd"].parent.exists()


def test_c22_nonzero_exit_rejects_even_valid_output(fake, scored):
    fake["returncode"] = 1
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))


@pytest.mark.parametrize("model", ["", "missing-provider", "provider/", "/model"])
def test_c22_model_required(fake, monkeypatch, model):
    monkeypatch.setattr(config, "OPENCODE_MODEL", model)
    with pytest.raises(llm.LLMUnavailable):
        llm.call_json(ex.SYSTEM, "提示詞", ex.SCHEMA)
    assert "command" not in fake


def test_c22_missing_executable(fake, monkeypatch):
    monkeypatch.setattr(config, "OPENCODE_CLI_PATH", "/不存在/opencode")
    with pytest.raises(llm.LLMUnavailable):
        llm.call_json(ex.SYSTEM, "提示詞", ex.SCHEMA)
    assert "command" not in fake


def test_c22_discovery(monkeypatch, tmp_path):
    exe = tmp_path / "opencode"
    exe.touch()
    monkeypatch.setattr(config, "OPENCODE_CLI_PATH", "")
    monkeypatch.setattr(llm.shutil, "which", lambda name: str(exe) if name == "opencode" else None)
    assert llm.find_opencode() == str(exe.resolve())


def test_c22_ancestor_configuration_rejected(tmp_path):
    root = tmp_path / "isolation"
    root.mkdir()
    (tmp_path / "opencode.json").write_text('{}')
    with pytest.raises(llm.LLMUnavailable):
        llm._check_opencode_isolation(root)


def test_c22_setup_failure_does_not_execute(fake, monkeypatch):
    def fail(root):
        raise OSError("C-22：假的隔離失敗")
    monkeypatch.setattr(llm, "opencode_env", fail)
    with pytest.raises(llm.LLMUnavailable):
        llm.call_json(ex.SYSTEM, "提示詞", ex.SCHEMA)
    assert "command" not in fake


def test_c22_posts_schema_privacy_and_rules_fallback(fake):
    wallet, nullifier = "0x" + "ab" * 20, "0x" + "cd" * 32
    text = f"售票 #26 {wallet} {nullifier}"
    payload = posts.rule_parse("售票 #26")
    fake["stdout"] = stream(json.dumps(payload))
    assert posts.parse_post(text) == (payload, "llm")
    assert wallet not in fake["command"][-1] and nullifier not in fake["command"][-1]
    fake["stdout"] = stream('{}')
    assert posts.parse_post(text) == (posts.rule_parse(text), "rules")


@pytest.mark.parametrize("field,value", [("price", "800"), ("price", float("nan")), ("ticket_ids", [True]),
                                       ("quantity", 1.5), ("is_resale", 1)])
def test_c22_posts_field_types(field, value):
    payload = posts.rule_parse("售票 #26")
    payload[field] = value
    with pytest.raises(llm.LLMUnavailable):
        llm.parse_opencode_output(stream(json.dumps(payload)), posts.SCHEMA)


def test_daily_limit_falls_back_to_template(fake, monkeypatch, scored):
    monkeypatch.setattr(config, "LLM_DAILY_LIMIT", 1)
    monkeypatch.setattr(llm, "_quota", {"day": "", "used": 0})
    assert ex.explain(scored).iloc[0] == PAYLOAD["explanations"][0]["text"]
    fake.clear()
    assert ex.explain(scored).iloc[0] != PAYLOAD["explanations"][0]["text"]
    assert "command" not in fake  # 超過上限就不再呼叫 OpenCode
