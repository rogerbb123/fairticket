"""完整流程：讀資料 → 特徵 → 分數 → 說明 → 輸出（規格書 13.4 格式）"""
from __future__ import annotations

import math

import networkx as nx
import pandas as pd

from .data import EventData
from .explain import explain
from .features import build_features
from .models import score


def run(data: EventData, use_llm: bool | None = None) -> tuple[list[dict], dict]:
    rows, graph, _ = run_scored(data, use_llm=use_llm)
    return rows, graph


def run_scored(data: EventData, use_llm: bool | None = None) -> tuple[list[dict], dict, pd.DataFrame]:
    """保留同一次分析的計分資料，供背景補說明，不重算特徵或分數。"""
    feats, g = build_features(data)
    s = score(feats)
    s["explanation"] = explain(s, use_llm=use_llm)
    rows = []
    for _, r in s.sort_values("risk_score", ascending=False).iterrows():
        rows.append({
            "eventId": data.event_id,
            "nullifier": r["nullifier"],
            "wallet": r["wallet"],
            "riskScore": int(r["risk_score"]),
            "level": r["level"],
            "clusterId": int(r["cluster_id"]),
            "clusterSize": int(r["cluster_size"]),
            "topReasons": list(r["top_reasons"]),
            "ruleHits": list(r["rule_hits"]),
            "components": {
                "iforest": round(float(r["iforest_score"]), 3),
                "cluster": round(float(r["cluster_risk"]), 3),
                "rules": round(float(r["rule_score"]), 3),
            },
            "features": {k: (None if isinstance(v, float) and math.isnan(v) else (bool(v) if isinstance(v, (bool,)) else v))
                         for k, v in {
                             "reg_delay_sec": float(r["reg_delay_sec"]),
                             "funder_fanin": float(r["funder_fanin"]),
                             "wallet_age_hr": round(float(r["wallet_age_hr"]), 1),
                             "funded_exact_price": bool(r["funded_exact_price"]),
                             "release_after_claim_hr": float(r["release_after_claim_hr"]),
                             "friend_transfer_used": bool(r["friend_transfer_used"]),
                             "gave_away_all": bool(r["gave_away_all"]),
                             "acquired": bool(r["acquired"]),
                             "transfer_discount": float(r["transfer_discount"]),
                             "sweep_fanin": float(r["sweep_fanin"]),
                             "layered_funding": float(r["layered_funding"]),
                             "cluster_reg_spread_sec": float(r["cluster_reg_spread_sec"]),
                         }.items()},
            "explanation": r["explanation"],
        })
    return rows, graph_view(g, s), s


def graph_view(g: nx.Graph, s: pd.DataFrame, min_cluster: int = 2) -> dict:
    """輸出人數 ≥ 2 的群組（含其金主），以及單獨一人但把票轉給別人的帳號（clusterId = -1，讓票的去向看得到），供後台關係圖使用"""
    by_wallet = s.set_index("wallet")
    hub_funding = g.graph.get("hub_funding", {})
    keep_clusters = set(s.loc[s["cluster_size"] >= min_cluster, "cluster_id"])
    regs = set(s["wallet"])
    nodes, keep = [], set()
    for comp in nx.connected_components(g):
        members = [w for w in comp if w in regs]
        if not members:
            continue
        cluster = int(by_wallet.loc[members[0], "cluster_id"])
        if cluster not in keep_clusters:
            if not any(d.get("kind") == "transfer" for _, _, d in g.subgraph(comp).edges(data=True)):
                continue
            cluster = -1
        for w in comp:
            keep.add(w)
            if w in regs:
                r = by_wallet.loc[w]
                node = {"id": w, "type": "registrant", "clusterId": cluster,
                        "riskScore": int(r["risk_score"]), "level": r["level"]}
                if w in hub_funding:
                    node["exchange"] = hub_funding[w]
                nodes.append(node)
            else:
                nodes.append({"id": w, "type": "funder", "clusterId": cluster})
    edges = []
    for u, v, d in g.edges(data=True):
        if u not in keep or v not in keep:
            continue
        src = d.get("src", u)
        edges.append({"source": src, "target": v if src == u else u, "kind": d.get("kind", "funding"),
                      "count": int(d.get("weight", 1)), "amount": round(int(d.get("amount_wei", 0)) / 1e18, 6),
                      "firstAt": d.get("first_at"), "lastAt": d.get("last_at")})
    return {"nodes": nodes, "edges": edges}
