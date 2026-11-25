"""紅隊評估：用「偵測邏輯沒有預期到」的黃牛手法測量真實成效。

simulate.py 的人頭集團是照著偵測特徵設計的（共同金主、剛好注資票價、開放就登記、很快釋出），
在那份資料上分數漂亮是理所當然的。這裡另外產生會針對偵測方式調整的攻擊者，看模型還剩多少能力：

  baseline        原本的人頭集團（對照組）
  exchange_noise  全部從交易所入金、金額加隨機、提早幾天入金、登記時間混在一般人裡；領票後很快釋出
  slow_ring       仍由同一個金主多層注資，但金額不固定、錢包提早養、登記分散、領票後隔幾天才釋出
  offchain_mules  找真人當人頭：用自己的舊錢包、自己的錢、正常時間登記，黃牛在鏈下付錢；
                  拿到票後以 0 元「指定轉讓」給買家（鏈上只看得到轉讓）
  entry_key_sale  同上，但不轉讓，而是授權買家手機的入場金鑰（鏈上完全看不到交易）
  sweep_ring      同 exchange_noise，但活動後成員把剩下的錢（含沒中籤的退款）轉回同一個回收錢包
                  （公開的空投女巫分析中最常見的「回收」行為）

用法：python -m fairticket_ai.redteam [--seeds 5] [--mode lottery|batch]
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

from .data import EventData
from .evaluate import false_positive_groups, metrics
from .features import build_features
from .models import HIGH, MEDIUM, score
from .simulate import DAY, EXCHANGE, HOUR, _wei, generate_scenario, offline_replay

PROFILES = ["baseline", "exchange_noise", "slow_ring", "sweep_ring", "offchain_mules", "entry_key_sale"]
RING = 20


def _normal_delay(rng, batch: bool, reg_duration: int) -> int:
    """與一般粉絲相同的登記時間分布（見 simulate.generate_scenario）"""
    if batch:
        return max(1, int(rng.exponential(20) if rng.random() < 0.6 else rng.uniform(60, reg_duration)))
    return max(1, int(rng.exponential(600) if rng.random() < 0.25 else rng.uniform(0, reg_duration)))


def generate_redteam(profile: str, seed: int = 42, mode: str = "lottery", ring_size: int = RING, n_normal: int = 200) -> dict:
    if n_normal < 12:
        raise ValueError("正常人數至少 12，四個子群各至少 3 人")
    sizes = [max(3, int(size * n_normal / 200)) for size in (10, 6, 12, 6)]
    normal = dict(n_normal=n_normal, club_size=sizes[0], friends_size=sizes[1],
                  company_size=sizes[2], solo_size=sizes[3])
    if profile not in PROFILES:
        raise ValueError(f"未知的攻擊手法：{profile}")
    if profile == "baseline":
        return generate_scenario(seed=seed, mode=mode, ring_size=ring_size, **normal)

    sc = generate_scenario(seed=seed, mode=mode, ring_size=0, **normal)
    # ring_size=0 仍會留下空的集團金主，移除
    sc["funders"] = [f for f in sc["funders"] if f["kind"] not in ("ring_boss", "ring_mule")]
    rng = np.random.default_rng(seed + 1000)
    batch = mode == "batch"
    reg_duration = sc["event"]["regDurationSec"]
    price = int(sc["event"]["priceWei"]) / 1e18
    funders, actors = sc["funders"], sc["actors"]

    def personal(fid: str, at: int, wei: int) -> None:
        funders.append({"id": fid, "kind": "personal", "fundedBy": None,
                        "createdAtSec": at - int(rng.integers(HOUR, 30 * DAY)), "balanceWei": str(wei + 10**16)})

    if profile == "slow_ring":
        funders.append({"id": "F-rt-boss", "kind": "ring_boss", "fundedBy": None, "createdAtSec": -90 * DAY,
                        "balanceWei": str(ring_size * 10**18)})
        for k in range(3):
            funders.append({"id": f"F-rt-mid{k}", "kind": "ring_mule", "fundedBy": "F-rt-boss",
                            "createdAtSec": -int(rng.integers(40 * DAY, 60 * DAY)), "balanceWei": str(8 * 10**18)})

    for i in range(ring_size):
        aid = f"x{i:02d}"
        fundings: list[dict] = []
        transfer = None
        release = None
        check_in = False
        sweep = None
        if profile in ("exchange_noise", "sweep_ring"):
            fundings.append({"funder": EXCHANGE, "atSec": -int(rng.integers(2 * DAY, 10 * DAY)),
                             "wei": _wei(price + float(rng.uniform(0.005, 0.08)))})
            release = int(rng.integers(10 * 60, 6 * HOUR)) if rng.random() < 0.75 else None
            if profile == "sweep_ring":
                sweep = {"to": "F-rt-collector", "afterSec": int(rng.integers(3 * DAY, 6 * DAY)), "wei": _wei(float(rng.uniform(0.003, 0.05)))}
        elif profile == "slow_ring":
            old = -int(rng.integers(20 * DAY, 50 * DAY))
            personal(f"F-rt-aged{i:02d}", old, 10**16)
            fundings.append({"funder": f"F-rt-aged{i:02d}", "atSec": old, "wei": _wei(0.01)})
            fundings.append({"funder": f"F-rt-mid{i % 3}", "atSec": -int(rng.integers(3 * DAY, 15 * DAY)),
                             "wei": _wei(price + float(rng.uniform(0.01, 0.2)))})
            release = int(rng.integers(2 * DAY, 5 * DAY)) if rng.random() < 0.75 else None
        else:  # offchain_mules / entry_key_sale：真人的舊錢包、自己的錢
            fund_at = -int(rng.integers(DAY, 60 * DAY))
            amount = round(float(rng.uniform(0.05, 2.0)), 2)
            personal(f"F-{aid}", fund_at, int(amount * 1e18))
            fundings.append({"funder": f"F-{aid}", "atSec": fund_at, "wei": _wei(amount)})
            if profile == "offchain_mules":
                transfer = {"afterSec": int(rng.integers(HOUR, 3 * DAY)), "to": f"buyer-{aid}", "priceWei": 0}  # 鏈下收錢
            check_in = profile == "entry_key_sale"  # 買家用授權的入場金鑰入場，鏈上看起來是本人入場
        actors.append({
            "id": aid, "role": "ring", "isScalper": True, "group": f"rt-{profile}",
            "fundings": fundings,
            "regDelaySec": _normal_delay(rng, batch, reg_duration),
            "claimDelaySec": int(rng.integers(HOUR, 40 * HOUR)),
            "releaseAfterClaimSec": release,
            "transfer": transfer,
            "sweep": sweep,
            "leaveQueue": False,
            "checkIn": check_in,
        })
    sc["event"]["description"] = f"紅隊情境：{profile}"
    return sc


def replay(sc: dict, seed: int) -> EventData:
    """offline_replay 再補上「指定轉讓」（simulate 的重播沒有轉讓）"""
    data = offline_replay(sc, seed=seed)
    by_id = {a["id"]: a for a in sc["actors"]}
    rows = []
    for t in data.acquisitions.itertuples(index=False):
        tr = by_id[t.wallet].get("transfer")
        if tr and t.block_time + tr["afterSec"] < data.now:
            rows.append((t.token_id, t.nullifier, f"N-{tr['to']}", t.wallet, tr["to"], t.block_time + tr["afterSec"], tr.get("priceWei", data.price_wei)))
    if rows:
        data.transfers = pd.DataFrame(rows, columns=["token_id", "from_nullifier", "to_nullifier", "from_wallet", "to_wallet", "block_time", "price_wei"])
    # 資金回收：登記期結束後把剩下的錢轉回同一個錢包
    reg_end = data.reg_start + sc["event"]["regDurationSec"]
    sweeps = [(a["id"], a["sweep"]["to"], int(a["sweep"]["wei"]), reg_end + a["sweep"]["afterSec"])
              for a in sc["actors"] if a.get("sweep") and reg_end + a["sweep"]["afterSec"] < data.now + 7 * DAY]
    # 容易誤判的正常行為：社員活動後把幹部代墊的錢還給幹部（看起來和「資金回收」一模一樣）
    rng = np.random.default_rng(seed + 99)
    sweeps += [(a["id"], "F-club-officer", int(0.5 * 10**18), reg_end + int(rng.integers(DAY, 4 * DAY)))
               for a in sc["actors"] if a["role"] == "club"]
    if sweeps:
        data.fundings = pd.concat([data.fundings, pd.DataFrame(sweeps, columns=data.fundings.columns)], ignore_index=True)
        data.now = max(data.now, max(s[3] for s in sweeps) + 1)
    return data


def run(seeds: int, mode: str, n_normal: int = 200) -> dict:
    out = {}
    for profile in PROFILES:
        res = []
        fp = []
        for k in range(seeds):
            data = replay(generate_redteam(profile, seed=42 + k, mode=mode, n_normal=n_normal), seed=7 + k)
            feats, _ = build_features(data)
            s = score(feats)
            truth = s["wallet"].map(data.truth).astype(bool)
            got = s["acquired"]
            res.append({
                "high": metrics(s["risk_score"] >= HIGH, truth),
                "medium": metrics(s["risk_score"] >= MEDIUM, truth),
                # 只看「拿到票的黃牛」：沒中籤的人頭本來就沒有票可以賣
                "high_acquired": metrics((s["risk_score"] >= HIGH) & got, truth & got),
            })
            fp.append(sum(v["high"] for k2, v in false_positive_groups(s, data.roles).items()))
        out[profile] = {
            key: {m: float(np.mean([r[key][m] for r in res])) for m in ("precision", "recall", "f1")}
            for key in ("high", "medium", "high_acquired")
        }
        out[profile]["normal_high"] = float(np.mean(fp))
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="紅隊評估")
    ap.add_argument("--seeds", type=int, default=5)
    ap.add_argument("--mode", choices=["lottery", "batch"], default="lottery")
    ap.add_argument("--emit", choices=PROFILES)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--ring", type=int, default=RING)
    ap.add_argument("--normal", type=int, default=200)
    args = ap.parse_args()
    if args.normal < 12:
        ap.error("正常人數至少 12，四個子群各至少 3 人")
    if args.emit:
        if args.ring < 0:
            ap.error("集團人數不得小於零")
        scenario = generate_redteam(args.emit, args.seed, args.mode, args.ring, args.normal)
        target = args.out or Path(__file__).resolve().parents[1] / "data" / f"redteam-{args.emit}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(scenario, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        return
    res = run(args.seeds, args.mode, args.normal)
    print(f"══ 紅隊評估（{'抽選' if args.mode == 'lottery' else '分批搶購'}，{args.seeds} 組種子平均；每組 {args.normal} 正常＋20 黃牛）══")
    print(f"{'手法':<16}{'高風險 精確':>10}{'高風險 召回':>10}{'中以上 召回':>10}{'有票黃牛召回':>10}{'正常被標高':>8}")
    for p, r in res.items():
        print(f"{p:<16}{r['high']['precision']:>12.0%}{r['high']['recall']:>12.0%}{r['medium']['recall']:>12.0%}"
              f"{r['high_acquired']['recall']:>13.0%}{r['normal_high']:>10.1f}")
    print("\n注意：模擬資料，不代表真實世界準確度；紅隊手法用來找模型的盲點。")


if __name__ == "__main__":
    main()
