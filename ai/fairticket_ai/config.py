import json
import os
from pathlib import Path

from dotenv import dotenv_values, load_dotenv

ROOT = Path(__file__).resolve().parents[2]
AI_DIR = ROOT / "ai"
DATA_DIR = AI_DIR / "data"
DEPLOY_DIR = ROOT / "deployments"

# 有 .env.<FT_NETWORK> 就先讀（先讀到的優先）：真實模式與體驗模式各自的設定放各自的檔案
_net = os.getenv("FT_NETWORK") or dotenv_values(ROOT / ".env").get("FT_NETWORK")
if _net:
    load_dotenv(ROOT / f".env.{_net}")
load_dotenv(ROOT / ".env")

NETWORK = os.getenv("FT_NETWORK", "localhost")
RPC_URL = os.getenv("ME_EVM_RPC_URL_LOCAL" if NETWORK == "localhost" else "ME_EVM_RPC_URL", "")
if NETWORK == "localhost" and not RPC_URL:
    RPC_URL = "http://127.0.0.1:8545"

SUPABASE_URL = os.getenv("SUPABASE_URL", "")
# 寫入 risk_scores 需要 secret key（RLS 只允許平台服務寫入）
SUPABASE_KEY = os.getenv("SUPABASE_SECRET_KEY", "")

ANTHROPIC_MODEL = os.getenv("ANTHROPIC_MODEL", "claude-opus-5-5")
# 中文說明由誰產生：claude-cli（本機 Claude Code 訂閱）／api（ANTHROPIC_API_KEY）／gemini（GEMINI_API_KEY）／template（固定模板）
# 未設定時：有 Anthropic 金鑰用 api，有 Gemini 金鑰用 gemini，否則用模板
LLM_BACKEND = os.getenv("LLM_BACKEND", "").strip().lower() or (
    "api" if os.getenv("ANTHROPIC_API_KEY") else "gemini" if os.getenv("GEMINI_API_KEY") else "template")
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "").strip() or "gemini-flash-latest"
CLAUDE_CLI_PATH = os.getenv("CLAUDE_CLI_PATH", "")       # 留空則自動尋找
# C-18、C-22：重新分析冷卻與本機 OpenCode 後端。
RECOMPUTE_COOLDOWN_SEC = int(os.getenv("RECOMPUTE_COOLDOWN_SEC", "30"))
OPENCODE_MODEL = os.getenv("OPENCODE_MODEL", "").strip()
OPENCODE_CLI_PATH = os.getenv("OPENCODE_CLI_PATH", "")
CLAUDE_CLI_TIMEOUT_SEC = int(os.getenv("CLAUDE_CLI_TIMEOUT_SEC", "120"))
# 公開部署用 opencode 時的保險：每天（UTC）最多呼叫幾次 LLM，超過就退回模板；0 表示不限
LLM_DAILY_LIMIT = int(os.getenv("LLM_DAILY_LIMIT", "0"))

# 特徵參數
FUNDING_WINDOW_SEC = 72 * 3600          # 登記前 72 小時內的資金來源（13.1）
WALLET_AGE_LOOKBACK_DAYS = 60           # 錢包年齡最多回溯幾天
HUB_OUT_DEGREE = 50                     # 注資對象超過此數視為交易所／熱錢包，不當作集團連結
LOUVAIN_MIN_COMPONENT = 60              # 連通元件超過此大小才用 Louvain 再切分


def load_deployment(network: str = NETWORK) -> dict:
    path = DEPLOY_DIR / f"{network}.json"
    if not path.exists():
        raise FileNotFoundError(f"找不到 {path}，請先部署合約")
    return json.loads(path.read_text(encoding="utf-8"))


def load_abi() -> list:
    return json.loads((DEPLOY_DIR / "FairTicket.abi.json").read_text(encoding="utf-8"))


SIM_EXCHANGE = "0xexchange"


def known_exchanges() -> set[str]:
    raw = os.getenv("KNOWN_EXCHANGE_WALLETS", "")
    # SIM_EXCHANGE：離線重播裡的交易所代號。人數少的情境裡它注資不到 HUB_OUT_DEGREE 個人，
    # 不列在這裡的話所有人會經由它連成同一個群組（2026-11-13 紅隊評估）。
    return {a.strip().lower() for a in raw.split(",") if a.strip()} | {SIM_EXCHANGE}
