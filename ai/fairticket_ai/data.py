"""AI 模組的共同資料格式。來源可以是鏈上索引（indexer.py）或模擬情境重播（simulate.py）。"""
from __future__ import annotations

from dataclasses import dataclass, field

import pandas as pd


def _df(cols: list[str]) -> pd.DataFrame:
    return pd.DataFrame(columns=cols)


@dataclass
class EventData:
    event_id: int
    price_wei: int
    reg_start: int
    start_time: int
    now: int  # 分析當下的鏈上時間
    # nullifier, wallet, block_time, kind(register|join_queue|order)
    registrations: pd.DataFrame = field(default_factory=lambda: _df(["nullifier", "wallet", "block_time", "kind"]))
    # from_wallet, to_wallet, amount_wei, block_time
    fundings: pd.DataFrame = field(default_factory=lambda: _df(["from_wallet", "to_wallet", "amount_wei", "block_time"]))
    # token_id, nullifier, wallet, block_time（領票或候補配對取得票券）
    acquisitions: pd.DataFrame = field(default_factory=lambda: _df(["token_id", "nullifier", "wallet", "block_time", "kind"]))
    # token_id, nullifier, wallet, block_time
    releases: pd.DataFrame = field(default_factory=lambda: _df(["token_id", "nullifier", "wallet", "block_time"]))
    # token_id, from_nullifier, to_nullifier, from_wallet, to_wallet, block_time, price_wei（指定轉讓的成交價）
    transfers: pd.DataFrame = field(
        default_factory=lambda: _df(["token_id", "from_nullifier", "to_nullifier", "from_wallet", "to_wallet", "block_time", "price_wei"])
    )
    # token_id, block_time
    checkins: pd.DataFrame = field(default_factory=lambda: _df(["token_id", "block_time"]))
    # 只有模擬資料才有：wallet -> 是否為人頭
    truth: dict[str, bool] | None = None
    # 只有模擬資料才有：wallet -> 角色（normal / ring / club / friends）
    roles: dict[str, str] | None = None

    @property
    def event_started(self) -> bool:
        return self.now >= self.start_time
