"""呼叫 LLM 取得結構化 JSON（AI-4 說明、AI-6 貼文解析共用）。

LLM_BACKEND（.env）：
- claude-cli：本機 Claude Code（`claude -p`），用登入的 Claude 訂閱。只適合本機 demo；公開部署請用 api。
- api：Anthropic API（ANTHROPIC_API_KEY）。
- gemini：Google Gemini API（GEMINI_API_KEY，模型 GEMINI_MODEL）。
- opencode：C-22，無工具代理（自架的公開部署也可用，搭配 LLM_DAILY_LIMIT）；旗標與設定格式已對 opencode 1.19.5 驗證（2026-11-12）。
- template：不呼叫 LLM（呼叫端改用模板或規則）。
任何失敗都丟出 LLMUnavailable，由呼叫端退回不用 LLM 的做法。
"""
from __future__ import annotations

import json
import os
import math
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import anthropic
import httpx

from . import config


class LLMUnavailable(Exception):
    """LLM 無法使用（未安裝、逾時、拒答、格式錯誤、餘額不足）"""


def backend() -> str:
    return config.LLM_BACKEND if config.LLM_BACKEND in ("claude-cli", "api", "gemini", "opencode") else "template"


def call_json(system: str, prompt: str, schema: dict, mode: str | None = None) -> dict:
    mode = mode or backend()
    # C-22、AI-6：外部貼文也不能把鏈上地址或匿名代號送入提示詞。
    system, prompt = (_hide_chain_identity(s) for s in (system, prompt))
    if mode in ("claude-cli", "api", "gemini", "opencode"):
        _take_quota()
    if mode == "claude-cli":
        return _cli(system, prompt, schema)
    if mode == "api":
        return _api(system, prompt, schema)
    if mode == "gemini":
        return _gemini(system, prompt, schema)
    if mode == "opencode":
        return _opencode(system, prompt, schema)
    raise LLMUnavailable("未啟用 LLM")


_quota_lock = threading.Lock()
_quota = {"day": "", "used": 0}


def _take_quota() -> None:
    """每天（UTC）最多 LLM_DAILY_LIMIT 次，超過就退回模板，避免公開服務刷爆額度。"""
    if config.LLM_DAILY_LIMIT <= 0:
        return
    day = time.strftime("%Y-%m-%d", time.gmtime())
    with _quota_lock:
        if _quota["day"] != day:
            _quota.update(day=day, used=0)
        if _quota["used"] >= config.LLM_DAILY_LIMIT:
            raise LLMUnavailable("今天的 LLM 呼叫次數已達上限")
        _quota["used"] += 1


def _hide_chain_identity(text: str) -> str:
    return re.sub(r"(?i)0x(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])", "[已隱去身分]", text)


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
        if resp.stop_reason == "refusal":
            raise LLMUnavailable("C-17：LLM 拒答")
        data = json.loads("".join(b.text for b in resp.content if b.type == "text"))
        if not isinstance(data, dict):
            raise LLMUnavailable("C-17：API 回應不是物件")
        return data
    except LLMUnavailable:
        raise
    except Exception as e:
        # C-17：建構、串流與解析失敗都退回模板，不把供應商原文寫入日誌。
        raise LLMUnavailable("C-17：API 呼叫或回應解析失敗") from e


# ---- Google Gemini API ----

GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"


def gemini_request(system: str, prompt: str, schema: dict, structured: bool = True) -> dict:
    gen = {"responseMimeType": "application/json"}
    if structured:
        gen["responseJsonSchema"] = schema
    else:
        # 模型不接受結構化輸出時：schema 寫進系統指示，回應仍由 _validate_schema 逐欄檢查
        system += "\n只回傳符合以下 JSON schema 的 JSON：\n" + json.dumps(schema, ensure_ascii=False)
    return {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": gen,
    }


def gemini_error_reason(r) -> str:
    """Google 錯誤的種類（例如 INVALID_ARGUMENT／API_KEY_INVALID）；只取代碼，不記原文"""
    try:
        err = r.json().get("error") or {}
        reasons = [d.get("reason") for d in err.get("details") or [] if d.get("reason")]
        return "／".join([err.get("status") or "", *reasons]).strip("／")
    except Exception:
        return ""


def parse_gemini_output(res: dict, schema: dict) -> dict:
    if (res.get("promptFeedback") or {}).get("blockReason"):
        raise LLMUnavailable("Gemini 拒答")
    cands = res.get("candidates") or []
    if not cands or cands[0].get("finishReason") not in (None, "STOP"):
        raise LLMUnavailable("Gemini 未正常完成回答")
    text = "".join(p.get("text", "") for p in (cands[0].get("content") or {}).get("parts", [])
                   if not p.get("thought"))
    data = json.loads(text)
    _validate_schema(data, schema)
    if not isinstance(data, dict):
        raise LLMUnavailable("Gemini 回應不是物件")
    return data


def _gemini(system: str, prompt: str, schema: dict) -> dict:
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise LLMUnavailable("未設定 GEMINI_API_KEY")
    try:
        # 金鑰放標頭（不放網址），錯誤訊息與日誌不會帶出金鑰
        def post(structured):
            return httpx.post(GEMINI_URL.format(model=config.GEMINI_MODEL),
                              json=gemini_request(system, prompt, schema, structured),
                              headers={"x-goog-api-key": key}, timeout=config.CLAUDE_CLI_TIMEOUT_SEC)
        r = post(True)
        if r.status_code == 400 and "API_KEY" not in gemini_error_reason(r):
            r = post(False)  # 格式不被接受（不是金鑰問題）：改用提示詞約束再試一次
        if r.status_code != 200:
            raise LLMUnavailable(f"Gemini HTTP {r.status_code} {gemini_error_reason(r)}".strip())
        return parse_gemini_output(r.json(), schema)
    except LLMUnavailable:
        raise
    except Exception as e:
        # 與 C-17 相同：連線、解析失敗都退回模板，不把供應商原文寫入日誌
        raise LLMUnavailable("Gemini 呼叫或回應解析失敗") from e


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


# ---- OpenCode（C-22，只限本機 demo）----

OPENCODE_AGENT = "fairticket-json"


def find_opencode() -> str | None:
    candidate = config.OPENCODE_CLI_PATH or shutil.which("opencode")
    if not candidate:
        return None
    path = Path(candidate).resolve()
    # C-22：不透過 shell 包裝檔，避免提示詞被當成指令。
    if not path.is_file() or path.suffix.lower() in (".cmd", ".bat", ".ps1"):
        return None
    return str(path)


def opencode_command(exe: str, prompt: str) -> list[str]:
    # C-22：旗標集中於此，已對 opencode 1.19.5 的 `opencode run --help` 核對。
    # --pure 不載入外部外掛；不加 --auto（沒被明確拒絕的權限也不自動放行）。
    # 呼叫端必須關掉標準輸入，否則 opencode 會一直等輸入。
    return [exe, "run", "--pure", "--model", config.OPENCODE_MODEL,
            "--agent", OPENCODE_AGENT, "--format", "json", "--", prompt]


def opencode_config(system: str, schema: dict) -> dict:
    # C-22：鍵名已對 opencode 1.19.5 驗證。不靠提示詞約束工具：全域與代理的權限都是 deny，
    # `opencode debug agent fairticket-json` 顯示 12 個工具全部停用、規則以全部拒絕結尾。
    provider = config.OPENCODE_MODEL.split("/", 1)[0]
    cfg = {
        "agent": {OPENCODE_AGENT: {
            "description": "C-22：只回傳結構化資料的無工具代理",
            "mode": "primary", "permission": "deny",
            "prompt": system + "\n只回傳符合以下 JSON schema 的 JSON，不要使用工具：\n"
                      + json.dumps(schema, ensure_ascii=False),
        }},
        "permission": "deny",
        "enabled_providers": [provider],
        "mcp": {}, "plugin": [], "instructions": [],
        "share": "disabled", "autoupdate": False, "snapshot": False,
    }
    # OpenCode Go 的金鑰沒有標準環境變數；用設定檔的 {env:…} 交給它，金鑰本身不寫進檔案。
    if provider == "opencode-go" and os.environ.get("OPENCODE_GO_API_KEY"):
        cfg["provider"] = {"opencode-go": {"options": {"apiKey": "{env:OPENCODE_GO_API_KEY}"}}}
    return cfg


def _check_opencode_isolation(root: Path) -> None:
    # C-22：設定會合併祖先與系統層來源；有任何來源就拒絕啟動，不猜測覆寫優先序。
    for parent in root.parents:
        for name in ("opencode.json", "opencode.jsonc", ".opencode", "AGENTS.md", "CLAUDE.md"):
            if (parent / name).exists():
                raise LLMUnavailable("C-22：暫存目錄上層有設定或指示，無法隔離 OpenCode")
    system_paths = [Path("/etc/opencode"), Path("/Library/Application Support/opencode")]
    if os.name == "nt":
        system_paths.append(Path(os.environ.get("PROGRAMDATA", "C:/ProgramData")) / "opencode")
    if any(p.exists() for p in system_paths):
        raise LLMUnavailable("C-22：存在系統層 OpenCode 設定，無法保證隔離")
    managed = Path("/Library/Managed Preferences")
    if managed.exists() and any(managed.glob("**/ai.opencode.managed.plist")):
        raise LLMUnavailable("C-22：存在受管理 OpenCode 設定，無法保證隔離")


def opencode_env(root: Path) -> dict[str, str]:
    # C-22：只建立子程序的環境，不改服務環境；不繼承 OPENCODE_*、NODE_OPTIONS、
    # MCP、外掛或專案機密。認證只允許供應商金鑰，不複製使用者的登入／設定檔。
    allowed = ("PATH", "SystemRoot", "WINDIR", "LANG", "LC_ALL",
               "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "OPENCODE_GO_API_KEY")
    env = {k: os.environ[k] for k in allowed if k in os.environ}
    dirs = {
        "HOME": "home", "USERPROFILE": "home", "APPDATA": "config", "LOCALAPPDATA": "data",
        "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data", "XDG_CACHE_HOME": "cache",
        "XDG_STATE_HOME": "state", "XDG_RUNTIME_DIR": "runtime", "TMPDIR": "tmp", "TMP": "tmp", "TEMP": "tmp",
        "OPENCODE_CONFIG_DIR": "config/opencode",
    }
    for key, name in dirs.items():
        path = root / name
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        env[key] = str(path)
    env.update({
        "OPENCODE_CONFIG": str(root / "config/opencode/opencode.json"),
        "OPENCODE_DB": ":memory:",
        "OPENCODE_DISABLE_CLAUDE_CODE": "true",
        "OPENCODE_DISABLE_PROJECT_CONFIG": "true",
        "OPENCODE_DISABLE_AUTOUPDATE": "true",
    })
    return env


def _validate_schema(value, schema: dict) -> None:
    """C-22：驗證 AI-4、AI-6 使用的物件、陣列、必要欄位與型別，不接受額外欄位。"""
    kinds = schema.get("type")
    kinds = kinds if isinstance(kinds, list) else [kinds]
    matches = {
        "object": isinstance(value, dict), "array": isinstance(value, list),
        "string": isinstance(value, str), "boolean": type(value) is bool,
        "integer": type(value) is int,
        "number": type(value) in (int, float) and math.isfinite(value), "null": value is None,
    }
    if not any(matches.get(kind, False) for kind in kinds):
        raise LLMUnavailable("C-22：回應欄位型別錯誤")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        if any(k not in value for k in schema.get("required", [])):
            raise LLMUnavailable("C-22：回應缺少必要欄位")
        if schema.get("additionalProperties") is False and value.keys() - props.keys():
            raise LLMUnavailable("C-22：回應含未允許的欄位")
        for key, item in value.items():
            if key in props:
                _validate_schema(item, props[key])
    elif isinstance(value, list):
        for item in value:
            _validate_schema(item, schema["items"])


def parse_opencode_output(stdout: bytes, schema: dict) -> dict:
    try:
        last_text = None
        for line in stdout.decode("utf-8").splitlines():
            if not line.strip():
                continue
            event = json.loads(line)
            kind = event["type"]
            # C-22：不接受工具呼叫、錯誤或不認得的事件格式，避免把失敗當成功。
            if kind not in ("text", "step_start", "step_finish"):
                raise LLMUnavailable("C-22：OpenCode 回報錯誤、工具呼叫或未知事件")
            part = event.get("part", {})
            if kind == "step_finish" and part.get("reason") not in (None, "stop"):
                raise LLMUnavailable("C-22：OpenCode 未正常完成回答")
            if kind == "text":
                if part.get("type", "text") != "text":
                    raise LLMUnavailable("C-22：OpenCode 文字事件格式錯誤")
                last_text = part["text"]
        if not isinstance(last_text, str):
            raise LLMUnavailable("C-22：OpenCode 沒有助理文字")
        text = last_text.strip()
        fenced = re.fullmatch(r"```(?:json)?\s*\n(.*?)\n```", text, re.S | re.I)
        if fenced:
            text = fenced.group(1)
        data = json.loads(text)
        _validate_schema(data, schema)
        if not isinstance(data, dict):
            raise LLMUnavailable("C-22：OpenCode 回應不是物件")
        return data
    except LLMUnavailable:
        raise
    except Exception as e:
        raise LLMUnavailable("C-22：無法解析 OpenCode 回應") from e


def _opencode(system: str, prompt: str, schema: dict) -> dict:
    try:
        if not re.fullmatch(r"[^/\s]+/[^\s]+", config.OPENCODE_MODEL):
            raise LLMUnavailable("C-22：請設定 OPENCODE_MODEL（provider/model）")
        exe = find_opencode()
        if not exe:
            raise LLMUnavailable("C-22：找不到可直接執行的 opencode 指令")
        with tempfile.TemporaryDirectory(prefix="ft-opencode-") as tmp:
            root = Path(tmp).resolve()
            _check_opencode_isolation(root)
            env = opencode_env(root)
            Path(env["OPENCODE_CONFIG"]).write_text(
                json.dumps(opencode_config(system, schema), ensure_ascii=False), encoding="utf-8")
            cwd = root / "work"
            cwd.mkdir()
            result = subprocess.run(opencode_command(exe, prompt), cwd=cwd, env=env,
                                    capture_output=True, timeout=config.CLAUDE_CLI_TIMEOUT_SEC,
                                    stdin=subprocess.DEVNULL)
            if result.returncode != 0:
                raise LLMUnavailable("C-22：OpenCode 執行失敗")
            data = parse_opencode_output(result.stdout, schema)
        # C-22：對話資料只允許寫入暫存目錄，清除成功後才回傳。
        return data
    except LLMUnavailable:
        raise
    except Exception as e:
        raise LLMUnavailable("C-22：OpenCode 隔離、執行或清理失敗") from e
