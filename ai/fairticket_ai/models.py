"""三種偵測方法與分數合成（規格書 13.3）。

  風險 = 0.4 × 孤立森林分數 + 0.4 × 群組風險 + 0.2 × 規則命中，換算 0–100；
  80 以上高風險、50–79 中風險。

  「高風險」只給有群組證據（所屬群組 ≥ 3 人）的帳號；單一個人的異常（例如把票 0 元轉給別人）最高只到中風險。
  原因（2026-11-10 紅隊評估）：在鏈上，「人頭 0 元轉讓、鏈下收錢」和「沒空去、把票送朋友」長得一模一樣，
  只憑個人行為判成高風險會誤傷正常人；這類情況交給主辦方看中風險名單判斷。
"""
from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest

WEIGHTS = {"iforest": 0.4, "cluster": 0.4, "rules": 0.2}
HIGH, MEDIUM = 80, 50
MIN_HIGH_CLUSTER = 3

# ── 1. 規則基準線 ──────────────────────────────────────────────
RULES = {
    "R1_集中注資且秒登記": lambda f: (f["funder_fanin"] >= 10) & (f["reg_delay_sec"] < 60) & ~_rush(f),
    "R2_新錢包剛好注資票價": lambda f: f["funded_exact_price"] & (f["wallet_age_hr"] < 72),
    "R3_票全部低價轉出": lambda f: f["gave_away_all"] & (f["transfer_discount"].fillna(0) >= 0.5),
    # 很快釋出只在「有群組」時才算：單一個人沒空去而釋出很正常（釋出也只拿得回原價）；
    # 群組成員紛紛領票後一天內就釋出，是「大量登記碰運氣、賣不掉就丟回去」的集團副作用（2026-11-10 紅隊評估）
    "R6_群組成員領票後一天內釋出": lambda f: (f["release_after_claim_hr"].fillna(np.inf) < 24) & (f["cluster_size"] >= MIN_HIGH_CLUSTER),
    "R4_大群組同步登記": lambda f: (f["cluster_size"] >= 10) & (f["cluster_reg_spread_sec"].fillna(np.inf) < 600) & ~_rush(f),
}
# 「資金回收到共同錢包」不設成規則：社員活動後把幹部代墊的錢還給幹部，在鏈上和集團回收資金一模一樣（紅隊評估的誤判陷阱）。
# 它只用來把錢包串成群組（features.build_graph 的 sweep 邊），並在群組風險中佔一小部分。


def _rush(f: pd.DataFrame) -> pd.Series:
    """分批搶購活動（見 features.build_features 的 rush_sale）"""
    return f["rush_sale"].astype(bool) if "rush_sale" in f else pd.Series(False, index=f.index)


def rule_hits(f: pd.DataFrame) -> pd.DataFrame:
    return pd.DataFrame({name: rule(f).astype(bool) for name, rule in RULES.items()})


def baseline_rule(f: pd.DataFrame) -> pd.Series:
    """規格書的規則基準線：資金來源資助 10 人以上，且登記延遲低於 60 秒。"""
    return RULES["R1_集中注資且秒登記"](f)


# ── 2. 孤立森林 ────────────────────────────────────────────────
def model_matrix(f: pd.DataFrame) -> pd.DataFrame:
    rush = _rush(f)
    sync = np.where((f["cluster_size"] >= 2) & ~rush, np.exp(-f["cluster_reg_spread_sec"].fillna(1e9) / 600.0), 0.0)
    return pd.DataFrame({
        "log_reg_delay": np.where(rush, 0.0, np.log1p(f["reg_delay_sec"])),
        "log_fanin": np.log1p(f["funder_fanin"]),
        "log_wallet_age": np.log1p(f["wallet_age_hr"]),
        "funded_exact": f["funded_exact_price"].astype(float),
        "gave_away": f["gave_away_all"].astype(float) * (0.5 + 0.5 * f["transfer_discount"].fillna(0)),
        "log_sweep": np.log1p(f["sweep_fanin"]),
        "log_cluster_size": np.log1p(f["cluster_size"]),
        "cluster_sync": sync,
    })


# 孤立森林：以「在這群人裡的百分位」為分數，但原始異常分數 s 低於 ANOMALY_FLOOR 的人（典型的正常人）一律降為 0。
# 只用百分位的話，就算整場都是正常人也一定有人被排到前面；只用 s 的絕對值，社團、福委會這類「少見但合法」的群體分數會偏高。
ANOMALY_FLOOR, ANOMALY_GATE, ANOMALY_FLAG = 0.45, 0.15, 0.62


def iforest_scores(f: pd.DataFrame, seed: int = 42) -> tuple[pd.Series, pd.Series]:
    """回傳（0–1 異常分數, 是否被判為異常）。"""
    x = model_matrix(f)
    if len(x) < 10:
        return pd.Series(0.0, index=f.index), pd.Series(False, index=f.index)
    m = IsolationForest(n_estimators=300, random_state=seed).fit(x)
    raw = pd.Series(-m.score_samples(x), index=f.index)
    gate = ((raw - ANOMALY_FLOOR) / ANOMALY_GATE).clip(0, 1)
    return raw.rank(pct=True) * gate, raw >= ANOMALY_FLAG


# ── 3. 關係圖群組風險 ──────────────────────────────────────────
def cluster_risk(f: pd.DataFrame) -> pd.Series:
    """群組越大、登記越同步、越多新錢包剛好注資、越多人把票全部轉出、越多人把錢回收到同一處，群組風險越高。"""
    g = f.groupby("cluster_id")
    size = g["nullifier"].transform("count")
    # 3 人起算、5 人滿分。原本是 10 人才滿分，5～8 人的集團就算行為訊號全中也只到中風險（2026-11-13 紅隊評估：
    # 5 人 1/25、8 人 18/40）；人數只是門檻，真正區分集團與社團／朋友的是下面的行為訊號。
    size_score = ((size - SIZE_FLOOR) / float(SIZE_FULL - SIZE_FLOOR)).clip(0, 1)
    sync = np.where(_rush(f), 0.0, np.exp(-f["cluster_reg_spread_sec"].fillna(1e9) / 600.0))
    exact = g["funded_exact_price"].transform("mean")
    fresh = (f["wallet_age_hr"] < 72).groupby(f["cluster_id"]).transform("mean")
    # 把票全部轉出的比例只在「有拿到票的成員」中計算（沒中籤的人無票可轉）
    gave_n = f["gave_away_all"].groupby(f["cluster_id"]).transform("sum")
    got = f["acquired"].groupby(f["cluster_id"]).transform("sum") if "acquired" in f else size
    resale = (gave_n / got.where(got > 0, 1)).clip(0, 1)
    swept = (f["sweep_fanin"] >= SWEEP_FLAG).groupby(f["cluster_id"]).transform("mean")
    # 很快釋出：單一個人沒空去很正常（不設成個人規則，釋出也只拿得回原價），
    # 但一個群組裡很多人都領票後一天內就釋出，是「大量登記碰運氣、賣不掉就丟回去」的集團副作用
    fast = ((f["release_after_claim_hr"].fillna(np.inf) < 24).groupby(f["cluster_id"]).transform("sum") / got.where(got > 0, 1)).clip(0, 1)
    # 取群組「最明顯的 3 個」行為訊號平均：黃牛集團通常同時出現好幾個（同步登記、剛好注資、新錢包、快速釋出…），
    # 正常群體頂多一兩個（社團：統一儲值、活動後還錢給幹部）。加權平均會讓訊號越多、每個的權重越小而被稀釋。
    signals = np.column_stack([np.asarray(x, dtype=float) for x in (sync, exact, fresh, fast, resale, swept)])
    behaviour = np.sort(np.nan_to_num(signals), axis=1)[:, -TOP_SIGNALS:].mean(axis=1)
    # 多層注資本身就是刻意隱藏共同金主：就算其他行為都像正常人（提早養錢包、分散登記、慢慢釋出），
    # 也至少進中風險名單給主辦方看；不直接判高風險（沒有轉賣或同步登記的證據）。
    layered = (f["layered_funding"] >= MIN_HIGH_CLUSTER).groupby(f["cluster_id"]).transform("mean") if "layered_funding" in f else 0.0
    return np.maximum(size_score * behaviour, LAYERED_FLOOR * size_score * (layered >= 0.5)).clip(0, 1)


SWEEP_FLAG = 5
SIZE_FLOOR, SIZE_FULL = 2, 5
LAYERED_FLOOR = 0.6
TOP_SIGNALS = 3


# ── 合成 ───────────────────────────────────────────────────────
FEATURE_LABELS = {
    "funder_fanin": "共同金主資助人數",
    "reg_delay_sec": "開放後登記秒數",
    "wallet_age_hr": "錢包年齡（小時）",
    "funded_exact_price": "剛好注資票價",
    "gave_away_all": "票全部轉出",
    "transfer_discount": "轉讓價低於原價的比例",
    "sweep_fanin": "資金回收錢包收到幾人的錢",
    "cluster_size": "所屬群組人數",
    "layered_funding": "經中間錢包多層注資的人數",
    "cluster_reg_spread_sec": "群組登記時間離散（秒）",
}


def _top_reasons(row: pd.Series, z: pd.Series) -> list[str]:
    """挑出最偏離正常方向的 3 項特徵，格式為「特徵=數值」。"""
    candidates = []
    for col, score in z.items():
        if score <= 0:
            continue
        val = row[col]
        if isinstance(val, (bool, np.bool_)):
            text = "true" if val else "false"
        elif pd.isna(val):
            continue
        else:
            text = f"{float(val):.0f}" if abs(float(val)) >= 10 else f"{float(val):.1f}"
        candidates.append((score, f"{col}={text}"))
    candidates.sort(reverse=True)
    return [c[1] for c in candidates[:3]]


def suspicion_z(f: pd.DataFrame) -> pd.DataFrame:
    """每個特徵「往可疑方向」偏離多少（越大越可疑），用來挑原因。"""
    def robust(s: pd.Series, invert: bool = False) -> pd.Series:
        s = s.astype(float)
        med = s.median()
        mad = (s - med).abs().median() or (s.std() or 1.0)
        z = (s - med) / mad
        return -z if invert else z
    return pd.DataFrame({
        "funder_fanin": robust(np.log1p(f["funder_fanin"])),
        "reg_delay_sec": robust(np.log1p(f["reg_delay_sec"]), invert=True),
        "wallet_age_hr": robust(np.log1p(f["wallet_age_hr"]), invert=True),
        "funded_exact_price": f["funded_exact_price"].astype(float) * 3,
        "gave_away_all": f["gave_away_all"].astype(float) * 3,
        "transfer_discount": np.where(f["gave_away_all"], 3 * f["transfer_discount"].fillna(0), 0.0),
        "sweep_fanin": np.where(f["sweep_fanin"] >= 3, np.log1p(f["sweep_fanin"]) * 1.5, 0.0),
        "cluster_size": robust(np.log1p(f["cluster_size"])),
        "layered_funding": np.where(f["layered_funding"] >= MIN_HIGH_CLUSTER, 4.0, 0.0) if "layered_funding" in f else 0.0,
        "cluster_reg_spread_sec": np.where(f["cluster_size"] >= 2, 3 * np.exp(-f["cluster_reg_spread_sec"].fillna(1e9) / 600.0), 0.0),
    }, index=f.index)


def score(f: pd.DataFrame, seed: int = 42) -> pd.DataFrame:
    out = f.copy()
    out["iforest_score"], out["iforest_flag"] = iforest_scores(f, seed=seed)
    out["cluster_risk"] = cluster_risk(f)
    hits = rule_hits(f)
    out["rule_hits"] = hits.apply(lambda r: [k for k, v in r.items() if v], axis=1)
    out["rule_score"] = hits.sum(axis=1) / 2.0  # 命中 1 條 = 0.5，2 條以上即滿分
    out["rule_score"] = out["rule_score"].clip(0, 1)
    out["baseline_rule"] = baseline_rule(f)
    combined = WEIGHTS["iforest"] * out["iforest_score"] + WEIGHTS["cluster"] * out["cluster_risk"] + WEIGHTS["rules"] * out["rule_score"]
    # 群組證據很強時直接採用（分批搶購沒有時間訊號，孤立森林與規則分數偏低，不應把明確的集團拉下來）
    combined = np.maximum(combined, out["cluster_risk"])
    out["risk_score"] = (combined * 100).round().astype(int)
    # 沒有群組證據的個人最高只到中風險（見檔案開頭說明）
    out["risk_score"] = np.where(out["cluster_size"] >= MIN_HIGH_CLUSTER, out["risk_score"], np.minimum(out["risk_score"], HIGH - 1))
    out["level"] = np.select([out["risk_score"] >= HIGH, out["risk_score"] >= MEDIUM], ["high", "medium"], "low")
    z = suspicion_z(f)
    out["top_reasons"] = [_top_reasons(f.loc[i], z.loc[i]) for i in f.index]
    return out
