"""呼叫 Claude 取得結構化 JSON（AI-4 說明、AI-6 貼文解析共用）。

LLM_BACKEND（.env）：
- claude-cli：本機 Claude Code（`claude -p`），用登入的 Claude 訂閱。只適合本機 demo；公開部署請用 api。
- api：Anthropic API（ANTHROPIC_API_KEY）。
- template：不呼叫 LLM（呼叫端改用模板或規則）。
任何失敗都丟出 LLMUnavailable，由呼叫端退回不用 LLM 的做法。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import anthropic

from . import config


class LLMUnavailable(Exception):
    """LLM 無法使用（未安裝、逾時、拒答、格式錯誤、餘額不足）"""


def backend() -> str:
    return config.LLM_BACKEND if config.LLM_BACKEND in ("claude-cli", "api") else "template"


def call_json(system: str, prompt: str, schema: dict, mode: str | None = None) -> dict:
    mode = mode or backend()
    if mode == "claude-cli":
        return _cli(system, prompt, schema)
    if mode == "api":
        return _api(system, prompt, schema)
    raise LLMUnavailable("未啟用 LLM")


# ---- Anthropic API ----

def _api(system: str, prompt: str, schema: dict) -> dict:
    try:
        client = anthropic.Anthropic()
        with client.beta.messages.stream(
            model=config.ANTHROPIC_MODEL,
            max_tokens=16000,
            system=system,
            messages=[{"role": "user", "content": prompt}],
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": schema}},
            # 安全分類器拒答時由伺服器自動改用備援模型
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        ) as stream:
            resp = stream.get_final_message()
    except anthropic.APIError as e:
        raise LLMUnavailable(f"API 錯誤：{e}") from e
    if resp.stop_reason == "refusal":
        raise LLMUnavailable("LLM 拒答")
    try:
        return json.loads("".join(b.text for b in resp.content if b.type == "text"))
    except json.JSONDecodeError as e:
        raise LLMUnavailable(f"回應不是 JSON：{e}") from e


# ---- Claude Code（claude -p）----

def find_cli() -> str | None:
    """找 claude 執行檔。Windows 上 npm 安裝的是 claude.cmd 包裝檔，直接找它背後的 claude.exe，
    避免經過 cmd.exe 時 JSON 參數的引號被改寫。"""
    if config.CLAUDE_CLI_PATH:
        return config.CLAUDE_CLI_PATH if Path(config.CLAUDE_CLI_PATH).exists() else None
    found = shutil.which("claude")
    if not found and os.name == "nt":
        npm_dir = Path(os.getenv("APPDATA", "")) / "npm"
        found = str(npm_dir / "claude.cmd") if (npm_dir / "claude.cmd").exists() else None
    if not found:
        native = Path.home() / ".local" / "bin" / ("claude.exe" if os.name == "nt" else "claude")
        return str(native) if native.exists() else None
    if found.lower().endswith((".cmd", ".ps1")):
        exe = Path(found).parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        if exe.exists():
            return str(exe)
    return found


def cli_command(exe: str, system: str, schema: dict) -> list[str]:
    return [
        exe, "-p",
        "--output-format", "json",
        "--json-schema", json.dumps(schema),
        "--system-prompt", system,
        "--model", config.ANTHROPIC_MODEL,
        "--effort", "low",
        "--tools", "",                 # 不給任何工具：只回答，不讀檔、不執行指令
        "--strict-mcp-config",          # 不載入使用者設定的 MCP 伺服器
        "--no-session-persistence",     # 不留對話紀錄
    ]


def cli_env() -> dict[str, str]:
    # 有 ANTHROPIC_API_KEY 時 Claude Code 會優先用它（可能沒餘額），拿掉以確保使用登入的訂閱
    return {k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")}


def parse_cli_output(stdout: bytes) -> dict:
    try:
        res = json.loads(stdout.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise LLMUnavailable(f"無法解析 claude 輸出：{e}") from e
    if res.get("is_error") or res.get("subtype") != "success":
        raise LLMUnavailable(f"claude 回報錯誤：{str(res.get('result') or res.get('subtype'))[:200]}")
    data = res.get("structured_output")
    if data is None and isinstance(res.get("result"), str):
        try:
            data = json.loads(res["result"])
        except json.JSONDecodeError as e:
            raise LLMUnavailable("claude 回應不是 JSON") from e
    if not isinstance(data, dict):
        raise LLMUnavailable("claude 回應格式錯誤")
    return data


def _cli(system: str, prompt: str, schema: dict) -> dict:
    exe = find_cli()
    if not exe:
        raise LLMUnavailable("找不到 claude 指令（npm i -g @anthropic-ai/claude-code 並登入，或設定 CLAUDE_CLI_PATH）")
    # 在空的暫存資料夾執行，不會讀到專案的 CLAUDE.md 或任何檔案
    with tempfile.TemporaryDirectory(prefix="ft-llm-") as cwd:
        try:
            p = subprocess.run(
                cli_command(exe, system, schema),
                input=prompt.encode("utf-8"),   # 走標準輸入，避開 Windows 命令列長度上限
                capture_output=True, cwd=cwd, env=cli_env(), timeout=config.CLAUDE_CLI_TIMEOUT_SEC,
            )
        except subprocess.TimeoutExpired as e:
            raise LLMUnavailable(f"claude 超過 {config.CLAUDE_CLI_TIMEOUT_SEC} 秒未回應") from e
        except OSError as e:
            raise LLMUnavailable(f"無法執行 claude：{e}") from e
    if p.returncode != 0 and not p.stdout:
        raise LLMUnavailable(f"claude 結束碼 {p.returncode}：{p.stderr.decode('utf-8', 'replace')[:200]}")
    return parse_cli_output(p.stdout)
