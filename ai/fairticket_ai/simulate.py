"""模擬資料產生器（AI-5，規格書 13.5）。

產生「情境檔」(scenario.json)，描述每位登記者的注資、登記時間與領票後行為。情境檔有兩種用法：
  1. offline_replay()：直接在 Python 重播成 EventData，用於快速評估模型（不需要鏈）
  2. contracts/scripts/seed-demo.js：在本機鏈上照時間軸實際送出交易，AI 再從鏈上讀回

群體設計：
  - 正常用戶：資金來源各自不同、錢包年齡長、登記時間分散（少數熱情粉絲開放後馬上登記）
  - 人頭集團：金主 → 2 個中間錢包 → 成員（多層注資）；剛好注資票價＋手續費；
    多數在開放後數十秒內登記，但有一部分刻意延後登記以躲避規則；中籤後很快釋出
  - 容易誤判的正常群體：社團幹部統一幫社員儲值、朋友約好同一分鐘登記
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

from .config import DATA_DIR, SIM_EXCHANGE
from .data import EventData

ETH = 10**18
EXCHANGE = "__exchange__"  # 保留代號：交易所熱錢包（本機鏈上以部署者帳號代替）
DAY = 86400
HOUR = 3600


def _wei(eth: float) -> str:
    return str(int(round(eth * 1e6)) * 10**12)


def generate_scenario(
    seed: int = 42,
    n_normal: int = 200,
    ring_size: int = 20,
    club_size: int = 10,
    friends_size: int = 6,
    company_size: int = 12,
    solo_size: int = 6,
    supply: int = 80,
    price_eth: float = 0.01,
    ring_evasion: float = 0.3,
    dispersed_share: float = 0.2,
    mode: str = "lottery",
    batch_secs: int = 10,
) -> dict:
    """n_normal 包含社團、朋友、公司福委會、熱血單人粉絲（他們都不是黃牛）。

    後兩群是「各騙過一種方法」的正常群體，用來檢驗三者合成是否優於單一方法（規格書 13.5）：
    - company：福委會統一匯「剛好票價」給員工，同事午休一起登記 → 關係圖會誤判；但錢包都很舊、沒有轉賣
    - solo：熱血粉絲從交易所提領剛好票價到新錢包、一開放就登記 → 孤立森林會誤判；但彼此沒有資金關係

    mode="batch"（分批搶購）：開賣瞬間大家都在搶，正常粉絲多半也在第一分鐘下單，人頭集團用程式在前幾秒下單。
    「下單速度」幾乎無法區分黃牛與真粉絲，偵測主要得靠資金關係與錢包特徵。
    """
    batch = mode == "batch"
    rng = np.random.default_rng(seed)
    reg_duration = 2 * DAY
    price = price_eth
    funders: list[dict] = []
    actors: list[dict] = []

    def personal_funder(fid: str, at: int, out_wei: int) -> str:
        funders.append({"id": fid, "kind": "personal", "fundedBy": None,
                        "createdAtSec": at - int(rng.integers(HOUR, 30 * DAY)), "balanceWei": str(out_wei + ETH // 100)})
        return fid

    def normal_like(aid: str, role: str, reg_delay: int, extra_fundings: list[dict] | None = None, fund_at: int | None = None) -> dict:
        fund_at = fund_at if fund_at is not None else -int(rng.integers(DAY, 60 * DAY))
        amount = round(float(rng.uniform(0.05, 2.0)), 2)
        fid = personal_funder(f"F-{aid}", fund_at, int(amount * ETH))
        fundings = [{"funder": fid, "atSec": fund_at, "wei": _wei(amount)}] + (extra_fundings or [])
        released = rng.random() < 0.05
        return {
            "id": aid, "role": role, "isScalper": False, "group": None,
            "fundings": fundings,
            "regDelaySec": int(reg_delay),
            "claimDelaySec": int(rng.integers(HOUR, 40 * HOUR)),
            "releaseAfterClaimSec": int(rng.integers(3 * DAY, 10 * DAY)) if released else None,
            "leaveQueue": bool(rng.random() < 0.1),
            "checkIn": bool(rng.random() < 0.9),
        }

    n_plain = n_normal - club_size - friends_size - company_size - solo_size
    for i in range(n_plain):
        # 25% 是熱情粉絲：開放後不久就登記；其餘分散在整個登記期間
        if batch:  # 搶購：六成開賣第一分鐘內下單，其餘之後才來（多半已售完）
            delay = rng.exponential(20) if rng.random() < 0.6 else rng.uniform(60, reg_duration)
        else:
            delay = rng.exponential(600) if rng.random() < 0.25 else rng.uniform(0, reg_duration)
        actors.append(normal_like(f"n{i:03d}", "normal", max(1, int(delay))))

    # 社團：幹部統一儲值（同一金主、相同金額），但登記時間分散
    club_officer = "F-club-officer"
    funders.append({"id": club_officer, "kind": "club_officer", "fundedBy": None,
                    "createdAtSec": -400 * DAY, "balanceWei": str(club_size * ETH // 2 + ETH // 100)})
    for i in range(club_size):
        a = normal_like(f"c{i:02d}", "club", int(rng.exponential(30)) + 1 if batch else int(rng.uniform(0, reg_duration)),
                        extra_fundings=[{"funder": club_officer, "atSec": -2 * DAY + i * 60, "wei": _wei(0.5)}])
        a["group"] = "club"
        actors.append(a)

    # 朋友：各自的資金，但約好在同一分鐘登記
    base = int(rng.integers(3, 20)) if batch else int(rng.integers(100, 3000))
    for i in range(friends_size):
        a = normal_like(f"p{i:02d}", "friends", base + int(rng.integers(0, 10 if batch else 60)))
        a["group"] = "friends"
        actors.append(a)

    # 公司福委會：同一個舊錢包匯「剛好票價＋手續費」給每位員工，員工午休時間一起登記，不轉賣、會入場
    hr = "F-company-welfare"
    gas_allowance = 0.001
    funders.append({"id": hr, "kind": "company", "fundedBy": None, "createdAtSec": -500 * DAY,
                    "balanceWei": str(int((company_size * (price + gas_allowance) + 0.05) * ETH))})
    lunch = int(rng.uniform(4 * HOUR, reg_duration - HOUR))
    if batch:
        lunch = 0  # 搶購：同事開賣時一起在辦公室按
    for i in range(company_size):
        a = normal_like(f"w{i:02d}", "company", lunch + int(rng.integers(1, 40 if batch else 300)),
                        extra_fundings=[{"funder": hr, "atSec": lunch - 20 * HOUR + i * 30, "wei": _wei(price + gas_allowance)}],
                        fund_at=-int(rng.integers(30 * DAY, 55 * DAY)))  # 員工錢包都用很久了（本機鏈最多回溯 60 天）
        a["releaseAfterClaimSec"] = None
        a["checkIn"] = True
        a["group"] = "company"
        actors.append(a)

    # 熱血單人粉絲：開放前從交易所提領剛好票價到新錢包，一開放就登記；彼此不認識、時間錯開
    for i in range(solo_size):
        fund_at = -int(rng.integers(8 * HOUR, 3 * DAY))
        actors.append({
            "id": f"s{i:02d}", "role": "solo", "isScalper": False, "group": None,
            "fundings": [{"funder": EXCHANGE, "atSec": fund_at, "wei": _wei(price + float(rng.uniform(0.0014, 0.002)))}],
            "regDelaySec": int(rng.uniform(2, 30)),
            "claimDelaySec": int(rng.integers(300, 6 * HOUR)),
            "releaseAfterClaimSec": None,
            "leaveQueue": False,
            "checkIn": True,
        })

    # 人頭集團：金主 → 中間錢包 → 成員
    boss = "F-ring-boss"
    mules = ["F-ring-mule"]
    per_mule = ring_size
    member_fund = price + gas_allowance
    funders.append({"id": boss, "kind": "ring_boss", "fundedBy": None, "createdAtSec": -2 * DAY,
                    "balanceWei": str(int((ring_size * member_fund + 0.05) * ETH))})
    for m in mules:
        funders.append({"id": m, "kind": "ring_mule", "fundedBy": boss, "createdAtSec": -6 * HOUR + int(rng.integers(0, 600)),
                        "balanceWei": str(int((per_mule * member_fund + 0.01) * ETH))})
    exchange = EXCHANGE
    n_dispersed = int(round(ring_size * dispersed_share))
    for i in range(ring_size):
        evasive = rng.random() < ring_evasion
        dispersed = i >= ring_size - n_dispersed
        if batch:  # 程式在開賣前 3 秒內下單；刻意躲避的成員晚一點、混在第一分鐘的人潮裡
            delay = rng.uniform(5, 60) if evasive else rng.uniform(1, 3)
        else:
            delay = rng.uniform(60, 900) if evasive else rng.uniform(2, 40)
        # 分散金主：改從交易所提領到新錢包，在資金關係圖上與集團不相連
        src = exchange if dispersed else mules[0]
        fundings = [{"funder": src, "atSec": -int(rng.integers(30 * 60, 3 * HOUR)),
                     "wei": _wei(member_fund + float(rng.uniform(0, 0.0002)))}]
        if evasive and rng.random() < 0.5:
            # 躲避「新錢包」特徵：事先用其他來源養錢包
            old = -int(rng.integers(20 * DAY, 50 * DAY))
            fid = personal_funder(f"F-aged-r{i:02d}", old, ETH // 50)
            fundings.insert(0, {"funder": fid, "atSec": old, "wei": _wei(0.02)})
        releases = rng.random() < 0.75
        actors.append({
            "id": f"r{i:02d}", "role": "ring", "isScalper": True, "group": "ring-1",
            "fundings": fundings,
            "regDelaySec": int(delay),
            "claimDelaySec": int(rng.integers(300, HOUR)),
            "releaseAfterClaimSec": int(rng.integers(6 * 60, 3 * HOUR)) if releases else None,
            "leaveQueue": False,
            "checkIn": bool(rng.random() < 0.2),
        })

    return {
        "version": 1,
        "seed": seed,
        "event": {
            "mode": mode,
            "batchSecs": batch_secs,
            "title": "資管系迎新晚會",
            "description": "資管系年度迎新晚會，含表演、抽獎與宵夜。此場次重播了 200 位正常用戶與 1 個 20 人的人頭集團，用來展示 AI 黃牛偵測。",
            "venue": "國際會議廳",
            "supply": supply,
            "priceWei": _wei(price),
            "royaltyBps": 500,
            "regDurationSec": reg_duration,
            "daysBeforeOpen": 61,
            "startAfterRegEndSec": 14 * DAY,
        },
        "funders": funders,
        "actors": actors,
    }


def wallet_of(actor_or_funder_id: str) -> str:
    """與 seed-demo.js 相同的確定性錢包：私鑰 = keccak256("fairticket-sim:<id>")"""
    from eth_account import Account
    from web3 import Web3

    return Account.from_key(Web3.keccak(text=f"fairticket-sim:{actor_or_funder_id}")).address.lower()


def offline_replay(scenario: dict, seed: int = 7, exchange: str = SIM_EXCHANGE) -> EventData:
    """不經過鏈，直接把情境重播成 EventData（抽選以隨機排列模擬）。錢包以 id 代替地址。"""
    rng = np.random.default_rng(seed)
    ev = scenario["event"]
    reg_start = 10_000_000
    reg_end = reg_start + ev["regDurationSec"]
    start_time = reg_end + ev["startAfterRegEndSec"]
    price = int(ev["priceWei"])

    fundings = []
    for f in scenario["funders"]:
        src = f["fundedBy"] or exchange
        fundings.append((src, f["id"], int(f["balanceWei"]), reg_start + f["createdAtSec"]))
    regs = []
    for a in scenario["actors"]:
        for fd in a["fundings"]:
            src = exchange if fd["funder"] == EXCHANGE else fd["funder"]
            fundings.append((src, a["id"], int(fd["wei"]), reg_start + fd["atSec"]))
        regs.append((f"N-{a['id']}", a["id"], reg_start + a["regDelaySec"], "register"))

    actors = scenario["actors"]
    batch = ev.get("mode") == "batch"
    if batch:
        # 分批搶購：早一批先配位，同一批隨機（與合約 settleBatch 相同的規則）
        regs = [(n, w, t, "order") for n, w, t, _ in regs]
        secs = ev.get("batchSecs", 10)
        keys = [(a["regDelaySec"] // secs, rng.random()) for a in actors]
        order = sorted(range(len(actors)), key=lambda i: keys[i])
    else:
        order = rng.permutation(len(actors))
    acq, rel = [], []
    token = 1
    now = reg_end + 3 * DAY
    for pos, idx in enumerate(order):
        a = actors[idx]
        if pos < ev["supply"]:
            t_claim = reg_start + a["regDelaySec"] + 15 if batch else reg_end + a["claimDelaySec"]
            acq.append((token, f"N-{a['id']}", a["id"], t_claim, "order" if batch else "claim"))
            if a["releaseAfterClaimSec"] is not None and t_claim + a["releaseAfterClaimSec"] < now:
                rel.append((token, f"N-{a['id']}", a["id"], t_claim + a["releaseAfterClaimSec"]))
            token += 1

    return EventData(
        event_id=1, price_wei=price, reg_start=reg_start, start_time=start_time, now=now,
        registrations=pd.DataFrame(regs, columns=["nullifier", "wallet", "block_time", "kind"]),
        fundings=pd.DataFrame(fundings, columns=["from_wallet", "to_wallet", "amount_wei", "block_time"]),
        acquisitions=pd.DataFrame(acq, columns=["token_id", "nullifier", "wallet", "block_time", "kind"]),
        releases=pd.DataFrame(rel, columns=["token_id", "nullifier", "wallet", "block_time"]),
        truth={a["id"]: a["isScalper"] for a in actors},
        roles={a["id"]: a["role"] for a in actors},
    )


def main() -> None:
    ap = argparse.ArgumentParser(description="產生 FairTicket 模擬情境檔")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--normal", type=int, default=200)
    ap.add_argument("--ring", type=int, default=20)
    ap.add_argument("--supply", type=int, default=80)
    ap.add_argument("--evasion", type=float, default=0.3, help="人頭刻意延後登記的比例")
    ap.add_argument("--mode", choices=["lottery", "batch"], default="lottery", help="售票方式")
    ap.add_argument("--out", type=Path, default=DATA_DIR / "scenario.json")
    args = ap.parse_args()
    sc = generate_scenario(seed=args.seed, n_normal=args.normal, ring_size=args.ring,
                           supply=args.supply, ring_evasion=args.evasion, mode=args.mode)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(sc, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已寫入 {args.out}：{len(sc['actors'])} 位登記者、{len(sc['funders'])} 個資金來源")


if __name__ == "__main__":
    main()
