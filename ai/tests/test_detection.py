"""AI-5 驗收：預設情境（200 正常＋1 個 20 人集團）達到第 3.4 節的精確率與召回率（≥ 80%）。"""
import pandas as pd
import pytest

from fairticket_ai.evaluate import evaluate_scored
from fairticket_ai.explain import explain
from fairticket_ai.features import build_features
from fairticket_ai.models import score
from fairticket_ai.pipeline import run
from fairticket_ai.simulate import generate_scenario, offline_replay


@pytest.fixture(scope="module")
def scored():
    data = offline_replay(generate_scenario(seed=42), seed=7)
    feats, _ = build_features(data)
    s = score(feats)
    return s, data


def test_feature_table_one_row_per_nullifier(scored):
    s, data = scored
    assert len(s) == 220  # 200 正常（含 4 種容易誤判的群體）＋20 人頭
    assert s["nullifier"].is_unique
    for col in ["reg_delay_sec", "funder_fanin", "wallet_age_hr", "funded_exact_price", "release_after_claim_hr",
                "friend_transfer_used", "checked_in", "cluster_size", "cluster_reg_spread_sec"]:
        assert col in s.columns


def test_precision_recall_meet_target(scored):
    s, data = scored
    truth = s["wallet"].map(data.truth).astype(bool)
    m = evaluate_scored(s, truth)["三者合成"]
    assert m["precision"] >= 0.8
    assert m["recall"] >= 0.8


def test_confounder_groups_not_high_risk(scored):
    s, data = scored
    roles = s["wallet"].map(data.roles)
    assert not ((roles == "club") & (s["level"] == "high")).any()
    assert not ((roles == "friends") & (s["level"] == "high")).any()
    assert not ((roles == "company") & (s["level"] == "high")).any()
    assert not ((roles == "solo") & (s["level"] == "high")).any()


def test_combined_beats_each_single_method(scored):
    """規格書 13.5：合成的 F1 必須高於任何單一方法（company 騙過關係圖、solo 騙過孤立森林）"""
    s, data = scored
    truth = s["wallet"].map(data.truth).astype(bool)
    m = evaluate_scored(s, truth)
    best_single = max(m[k]["f1"] for k in ("只用規則", "只用孤立森林", "只用關係圖"))
    assert m["三者合成"]["f1"] > best_single
    assert m["只用關係圖"]["precision"] < 1.0  # 確認 company 群體真的騙過了關係圖


def test_scores_in_range_with_three_reasons(scored):
    s, _ = scored
    assert s["risk_score"].between(0, 100).all()
    high = s[s["level"] == "high"]
    assert (high["top_reasons"].map(len) == 3).all()


def test_template_explanations_short_and_present(scored):
    s, _ = scored
    ex = explain(s, use_llm=False)
    flagged = s["level"].isin(["high", "medium"])
    assert (ex[flagged].str.len() > 0).all()
    assert (ex[flagged].str.len() <= 60).all()
    assert (ex[~flagged] == "").all()


def test_pipeline_output_format():
    data = offline_replay(generate_scenario(seed=1), seed=1)
    rows, graph = run(data, use_llm=False)
    r = rows[0]
    for k in ["eventId", "nullifier", "riskScore", "level", "clusterId", "topReasons", "explanation"]:
        assert k in r
    assert graph["nodes"] and graph["edges"]


def test_batch_mode_speed_alone_fails_but_combined_works():
    """分批搶購：大家都在開賣瞬間下單，光看速度會誤判大量真粉絲；三者合成仍要達標（模擬資料）"""
    sc = generate_scenario(seed=42, mode="batch")
    data = offline_replay(sc, seed=7)
    assert set(data.registrations["kind"]) == {"order"}
    assert len(data.acquisitions) == sc["event"]["supply"]
    feats, _ = build_features(data)
    s = score(feats)
    truth = s["wallet"].map(data.truth).astype(bool)
    res = evaluate_scored(s, truth)
    assert res["只用規則"]["precision"] < 0.6
    assert res["三者合成"]["precision"] >= 0.9 and res["三者合成"]["recall"] >= 0.9
