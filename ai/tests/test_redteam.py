"""紅隊評估（2026-11-10）：偵測邏輯沒有預期到的黃牛手法。

這裡不要求「抓得到」——多數手法在鏈上本來就無法和正常人區分（見 redteam.py 說明），
要求的是：①不因為黃牛換了手法就大量誤判正常人 ②已知的集團手法維持成效 ③資金回收的集團至少進中風險名單。
"""
import pytest

from fairticket_ai.features import build_features
from fairticket_ai.models import HIGH, MEDIUM, score
from fairticket_ai.redteam import PROFILES, generate_redteam, replay


def _scored(profile: str, mode: str, seed: int = 42):
    data = replay(generate_redteam(profile, seed=seed, mode=mode), seed=7)
    feats, _ = build_features(data)
    s = score(feats)
    s["truth"] = s["wallet"].map(data.truth).astype(bool)
    s["role"] = s["wallet"].map(data.roles)
    return s


@pytest.mark.parametrize("mode", ["lottery", "batch"])
@pytest.mark.parametrize("profile", PROFILES)
def test_no_normal_user_flagged_high(profile, mode):
    """包含「社員活動後把錢還給幹部」這種和資金回收長得一樣的正常行為"""
    s = _scored(profile, mode)
    assert not ((~s["truth"]) & (s["risk_score"] >= HIGH)).any()


@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_known_ring_still_caught(mode):
    s = _scored("baseline", mode)
    ring = s[s["truth"]]
    assert (ring["risk_score"] >= HIGH).mean() >= 0.8


@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_sweep_ring_reaches_review_list(mode):
    """把錢回收到同一個錢包的集團：不判高風險（社員還錢長得一樣），但多數要進中風險名單給主辦方看"""
    s = _scored("sweep_ring", mode)
    ring = s[s["truth"]]
    assert (ring["risk_score"] >= MEDIUM).mean() >= 0.6


def test_individual_never_high_without_group():
    """把票 0 元轉給別人：和「沒空去、送朋友」在鏈上一模一樣，個人最高只到中風險"""
    s = _scored("offchain_mules", "lottery")
    solo = s[s["cluster_size"] < 3]
    assert (solo["risk_score"] < HIGH).all()
    # 特徵確實看到了轉讓（分析當下還沒轉出的人頭除外）
    assert s.loc[s["truth"] & s["acquired"], "gave_away_all"].mean() >= 0.5


@pytest.mark.parametrize("mode", ["lottery", "batch"])
@pytest.mark.parametrize("ring", [6, 8])
def test_small_ring_caught(ring, mode):
    """2026-11-13：群組人數原本 10 人才滿分，5～8 人的集團只到中風險"""
    data = replay(generate_redteam("baseline", seed=42, mode=mode, ring_size=ring), seed=7)
    feats, _ = build_features(data)
    s = score(feats)
    truth = s["wallet"].map(data.truth).astype(bool)
    assert (s.loc[truth, "risk_score"] >= HIGH).mean() >= 0.8
    assert not ((~truth) & (s["risk_score"] >= HIGH)).any()


@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_small_event_not_merged_through_exchange(mode):
    """2026-11-13：人數少時交易所注資不到 HUB_OUT_DEGREE 個人，所有人被連成同一群，集團反而抓不到"""
    data = replay(generate_redteam("baseline", seed=42, mode=mode, ring_size=10, n_normal=20), seed=7)
    feats, _ = build_features(data)
    s = score(feats)
    truth = s["wallet"].map(data.truth).astype(bool)
    assert s.loc[~truth, "cluster_size"].max() < 10
    assert (s.loc[truth, "risk_score"] >= HIGH).mean() >= 0.8
    assert not ((~truth) & (s["risk_score"] >= HIGH)).any()


@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_three_person_group_stays_out_of_high(mode):
    """3 人可能只是朋友：就算行為訊號全中也只到中風險，交給主辦方看"""
    data = replay(generate_redteam("baseline", seed=42, mode=mode, ring_size=3), seed=7)
    feats, _ = build_features(data)
    s = score(feats)
    assert not ((~s["wallet"].map(data.truth).astype(bool)) & (s["risk_score"] >= HIGH)).any()


@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_slow_ring_reaches_review_list(mode):
    """2026-11-13：金主經中間錢包分兩層發錢、提早養錢包、分散登記。其他行為都像正常人，靠多層注資進中風險名單；不判高風險"""
    s = _scored("slow_ring", mode)
    ring = s[s["truth"]]
    assert (ring["risk_score"] >= MEDIUM).mean() >= 0.9
    assert (ring["layered_funding"] >= 3).mean() >= 0.9
    assert (s.loc[~s["truth"], "layered_funding"] == 0).all()


def test_graph_shows_full_path():
    """後台關係圖的資料要畫得出完整金流：邊有時間、交易所入金看得到來源、單獨把票轉出的帳號也在圖上（AI-3）"""
    from fairticket_ai.pipeline import run

    _, graph = run(replay(generate_redteam("sweep_ring", seed=42), seed=7), use_llm=False)
    assert all(e["firstAt"] is not None for e in graph["edges"] if e["kind"] in ("funding", "sweep"))
    assert any(e["kind"] == "sweep" for e in graph["edges"])
    assert sum(1 for n in graph["nodes"] if n.get("exchange")) >= 9  # 人頭都從交易所入金

    _, graph = run(replay(generate_redteam("offchain_mules", seed=42), seed=7), use_llm=False)
    solo = {n["id"] for n in graph["nodes"] if n["clusterId"] == -1}
    gave = [e for e in graph["edges"] if e["kind"] == "transfer" and e["source"] in solo]
    assert gave and all(e["target"] in solo for e in gave)
