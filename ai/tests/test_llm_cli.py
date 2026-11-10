"""AI-4：用 Claude Code（claude -p）產生說明。測試不呼叫真的 Claude，改用假的 claude 執行檔。"""
import json
import sys
import textwrap

import pytest

from fairticket_ai import config, explain as ex, llm
from fairticket_ai.features import build_features
from fairticket_ai.models import score
from fairticket_ai.simulate import generate_scenario, offline_replay

ORIGINAL_ARGS = llm.cli_command("claude", ex.SYSTEM, ex.SCHEMA)[1:]   # 假 claude 也收到同一組參數

@pytest.fixture(scope="module")
def scored():
    data = offline_replay(generate_scenario(seed=42), seed=7)
    feats, _ = build_features(data)
    return score(feats)


def fake_cli(tmp_path, body: str):
    """建立假的 claude：記錄收到的參數、環境與標準輸入，再執行 body"""
    script = tmp_path / "fake_claude.py"
    script.write_text(textwrap.dedent(f"""
        import json, os, sys
        sys.stdout.reconfigure(encoding="utf-8")   # 真的 claude 輸出 UTF-8；Windows 的 Python 預設是 Big5
        prompt = sys.stdin.buffer.read().decode("utf-8")
        json.dump({{"argv": sys.argv[1:], "has_key": "ANTHROPIC_API_KEY" in os.environ, "prompt": prompt, "cwd": os.getcwd()}},
                  open(r"{tmp_path / 'seen.json'}", "w", encoding="utf-8"), ensure_ascii=False)
    """) + textwrap.dedent(body), encoding="utf-8")
    return script


@pytest.fixture
def use_fake(monkeypatch, tmp_path):
    def install(body):
        script = fake_cli(tmp_path, body)
        monkeypatch.setattr(llm, "find_cli", lambda: "fake")
        monkeypatch.setattr(llm, "cli_command", lambda exe, system, schema: [sys.executable, str(script), *ORIGINAL_ARGS])
        monkeypatch.setattr(config, "LLM_BACKEND", "claude-cli")
        monkeypatch.setenv("ANTHROPIC_API_KEY", "should-not-leak")
        return tmp_path / "seen.json"
    return install


def test_cli_command_disables_tools_and_mcp():
    args = llm.cli_command("claude", ex.SYSTEM, ex.SCHEMA)
    assert args[args.index("--tools") + 1] == ""
    assert "--strict-mcp-config" in args and "--no-session-persistence" in args
    assert json.loads(args[args.index("--json-schema") + 1]) == ex.SCHEMA


def test_cli_success_uses_llm_text_and_hides_identity(use_fake, scored):
    seen = use_fake("""
        items = json.loads(prompt[prompt.index("["):])
        out = {"explanations": [{"id": it["id"], "text": f"說明{it['id']}"} for it in items]}
        print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": json.dumps(out), "structured_output": out}, ensure_ascii=False))
    """)
    out = ex.explain(scored)
    flagged = scored["level"].isin(["high", "medium"])
    assert out[flagged].str.startswith("說明").all()
    info = json.loads(seen.read_text(encoding="utf-8"))
    assert info["has_key"] is False                      # 不把 API 金鑰傳給 claude
    for w in scored.loc[flagged, "wallet"].head(5):       # 提示詞不含地址與匿名代號
        assert w.lower() not in info["prompt"].lower()
    for n in scored.loc[flagged, "nullifier"].head(5):
        assert n[:10] not in info["prompt"]


@pytest.mark.parametrize("body", [
    'print(json.dumps({"type": "result", "subtype": "success", "is_error": True, "result": "Credit balance is too low"}))',
    'print("not json")',
    'sys.exit(3)',
    'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "structured_output": {"oops": 1}}))',
])
def test_cli_failure_falls_back_to_template(use_fake, scored, body):
    use_fake(body)
    out = ex.explain(scored)
    tpl = ex.explain(scored, use_llm=False)
    assert out.equals(tpl)


def test_missing_cli_falls_back(monkeypatch, scored):
    monkeypatch.setattr(config, "LLM_BACKEND", "claude-cli")
    monkeypatch.setattr(llm, "find_cli", lambda: None)
    assert ex.explain(scored).equals(ex.explain(scored, use_llm=False))
