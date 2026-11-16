"""特徵表（規格書 13.2）：以「一場活動中的一個匿名代號」為一列。"""
from __future__ import annotations

import networkx as nx
import numpy as np
import pandas as pd

from .config import FUNDING_WINDOW_SEC, HUB_OUT_DEGREE, LOUVAIN_MIN_COMPONENT, WALLET_AGE_LOOKBACK_DAYS, known_exchanges
from .data import EventData

GAS_TOLERANCE_WEI = 2 * 10**15  # 0.002：「剛好等於票價＋手續費」的容許範圍


def _hubs(fundings: pd.DataFrame) -> set[str]:
    """注資對象過多的錢包（交易所、熱錢包）不視為集團關係。"""
    out_deg = fundings.groupby("from_wallet")["to_wallet"].nunique()
    return set(out_deg[out_deg > HUB_OUT_DEGREE].index) | known_exchanges()


def build_graph(data: EventData, hubs: set[str]) -> nx.Graph:
    """節點為錢包；邊為資金轉帳（排除交易所）與指定轉讓。只保留與登記者相連的部分（最多兩跳）。"""
    regs = set(data.registrations["wallet"])
    f = data.fundings[~data.fundings["from_wallet"].isin(hubs)]
    direct = f[f["to_wallet"].isin(regs)]
    funders = set(direct["from_wallet"])
    upstream = f[f["to_wallet"].isin(funders)]
    g = nx.Graph()
    g.add_nodes_from(regs)
    for df in (direct, upstream):
        for row in df.itertuples(index=False):
            _add_flow(g, row.from_wallet, row.to_wallet, "funding", row.amount_wei, row.block_time)
    for row in data.transfers.itertuples(index=False):
        _add_flow(g, row.from_wallet, row.to_wallet, "transfer", row.price_wei, row.block_time)
    # 資金回收（Arbitrum 反女巫的 sweep 圖）：登記後把錢轉到同一個「回收錢包」的登記者連在一起
    sweeps = _sweeps(data, hubs)
    fanin = sweeps.groupby("to_wallet")["from_wallet"].nunique()
    for row in sweeps[sweeps["to_wallet"].map(fanin) >= SWEEP_MIN_FANIN].itertuples(index=False):
        _add_flow(g, row.from_wallet, row.to_wallet, "sweep", row.amount_wei, row.block_time)
    _link_same_amount_funding(g, data, hubs, regs)
    # 交易所入金不當作關係（不是邊），但後台關係圖要畫得出「錢最早從哪來」：另外記在圖上
    hub = data.fundings[data.fundings["from_wallet"].isin(hubs) & data.fundings["to_wallet"].isin(regs)]
    g.graph["hub_funding"] = {
        w: {"count": int(len(rows)), "amount": round(sum(int(a) for a in rows["amount_wei"]) / 1e18, 6),
            "firstAt": int(rows["block_time"].min()), "lastAt": int(rows["block_time"].max())}
        for w, rows in hub.groupby("to_wallet")
    }
    return g


def _add_flow(g: nx.Graph, a: str, b: str, kind: str, amount, at=None) -> None:
    """加一筆資金／轉讓邊：weight＝筆數；另記方向（src）、累計金額（amount_wei）與最早／最晚時間，供後台關係圖標示。"""
    d = g.get_edge_data(a, b)
    try:
        amt = int(amount) if amount is not None and amount == amount else 0
    except (TypeError, ValueError):
        amt = 0
    at = int(at) if at is not None and at == at else None
    if d is None:
        g.add_edge(a, b, weight=1, kind=kind, src=a, amount_wei=amt, first_at=at, last_at=at)
    else:
        d["weight"] = d.get("weight", 0) + 1
        d["amount_wei"] = d.get("amount_wei", 0) + amt
        if at is not None:
            d["first_at"] = at if d.get("first_at") is None else min(d["first_at"], at)
            d["last_at"] = at if d.get("last_at") is None else max(d["last_at"], at)


SWEEP_MIN_FANIN = 3  # 至少 3 位登記者把錢轉到同一個錢包，才視為「回收」


def _sweeps(data: EventData, hubs: set[str]) -> pd.DataFrame:
    """登記者在登記之後轉出的錢（不含轉給交易所、熱錢包或其他登記者）"""
    regs = data.registrations.sort_values("block_time").drop_duplicates("wallet")[["wallet", "block_time"]]
    f = data.fundings.merge(regs.rename(columns={"wallet": "from_wallet", "block_time": "reg_time"}), on="from_wallet")
    reg_set = set(regs["wallet"])
    return f[(f["block_time"] > f["reg_time"]) & ~f["to_wallet"].isin(hubs) & ~f["to_wallet"].isin(reg_set)]


SAME_AMOUNT_TOLERANCE_WEI = 5 * 10**14  # 0.0005
SAME_TIME_WINDOW_SEC = 3600


def _link_same_amount_funding(g: nx.Graph, data: EventData, hubs: set[str], regs: set[str]) -> None:
    """分散金主的反制（金額指紋）。人頭改從交易所入金時，交易所不當作節點，這些錢包在關係圖上會斷開；
    這裡用「1 小時內收到幾乎相同的『剛好票價＋手續費』」把它們接回去。

    為了不把兩個無關的群組串在一起（例如剛好同時段匯票價的公司福委會與人頭集團）：
      1. 只有「孤兒錢包」（從交易所收到剛好票價、在資金關係圖上沒有其他連結）會被連結；
      2. 孤兒之間先互相連結成小群；
      3. 每個小群只接到「金額指紋相符最多」的那一個既有群組，不會同時接兩個群組而變成橋樑。
    """
    price = int(data.price_wei)
    f = data.fundings[data.fundings["to_wallet"].isin(regs)].copy()
    if f.empty:
        return
    f["amount_wei"] = f["amount_wei"].map(int)
    f = f[f["amount_wei"].map(lambda a: price <= a <= price + GAS_TOLERANCE_WEI)].sort_values("block_time")
    if f.empty:
        return
    base = {n: i for i, comp in enumerate(nx.connected_components(g)) for n in comp}
    comp_regs: dict[int, int] = {}
    for w in regs:
        comp_regs[base[w]] = comp_regs.get(base[w], 0) + 1
    hub_funded = set(f[f["from_wallet"].isin(hubs)]["to_wallet"])
    orphans = {w for w in hub_funded if comp_regs.get(base.get(w), 0) == 1 and g.degree(w) == 0}
    if not orphans:
        return

    rows = list(f.itertuples(index=False))
    pairs = []  # (孤兒, 對象) 金額指紋相符
    for i, a in enumerate(rows):
        for b in rows[i + 1:]:
            if b.block_time - a.block_time > SAME_TIME_WINDOW_SEC:
                break
            if a.to_wallet == b.to_wallet or abs(a.amount_wei - b.amount_wei) > SAME_AMOUNT_TOLERANCE_WEI:
                continue
            if a.to_wallet in orphans or b.to_wallet in orphans:
                pairs.append((a.to_wallet, b.to_wallet))

    # 2. 孤兒之間互相連結
    for a, b in pairs:
        if a in orphans and b in orphans:
            g.add_edge(a, b, weight=1, kind="same_amount")
    # 3. 每個孤兒小群只接到相符次數最多的那一個既有群組
    groups = [c for c in nx.connected_components(g.subgraph(orphans))]
    for grp in groups:
        votes: dict[int, list[tuple[str, str]]] = {}
        for a, b in pairs:
            o, other = (a, b) if a in grp else (b, a) if b in grp else (None, None)
            if o is None or other in orphans:
                continue
            votes.setdefault(base[other], []).append((o, other))
        if votes:
            best = max(votes.values(), key=len)
            for o, other in best:
                g.add_edge(o, other, weight=1, kind="same_amount")


LAYER_MIN_MIDDLE, LAYER_MIN_EACH = 2, 2


def _layered(g: nx.Graph, regs: set[str]) -> dict[str, float]:
    """多層注資：同一個錢包把錢交給至少 2 個中間錢包，每個中間錢包再各自注資至少 2 位登記者。
    回傳 登記者 -> 同一個上游底下共有幾位登記者。社團幹部、福委會是一層（幹部直接給社員），
    一般人的資金來源各自獨立；刻意分一層再發下去，是為了不讓人頭看起來有共同金主（2026-11-13 紅隊評估 slow_ring）。"""
    def funded(node):  # node 直接注資的對象
        return {n for n in g.neighbors(node) if g[node][n].get("kind") == "funding" and g[node][n].get("src") == node}
    out: dict[str, float] = {}
    for boss in g.nodes:
        if boss in regs:
            continue
        mids = [m for m in funded(boss) if m not in regs and len(funded(m) & regs) >= LAYER_MIN_EACH]
        if len(mids) < LAYER_MIN_MIDDLE:
            continue
        members = set().union(*(funded(m) & regs for m in mids))
        for w in members:
            out[w] = max(out.get(w, 0), len(members))
    return out


def detect_clusters(g: nx.Graph, registrants: set[str], seed: int = 42) -> dict[str, int]:
    """連通元件即為群組；過大的元件再用 Louvain 切分。回傳 wallet -> cluster_id。"""
    cluster_of: dict[str, int] = {}
    cid = 0
    for comp in nx.connected_components(g):
        parts = [comp]
        if len(comp) > LOUVAIN_MIN_COMPONENT:
            parts = nx.community.louvain_communities(g.subgraph(comp), weight="weight", seed=seed)
        for part in parts:
            for node in part:
                cluster_of[node] = cid
            cid += 1
    return cluster_of


def build_features(data: EventData) -> tuple[pd.DataFrame, nx.Graph]:
    regs = data.registrations.sort_values("block_time").drop_duplicates("nullifier").copy()
    fund = data.fundings.copy()
    fund["amount_wei"] = fund["amount_wei"].astype(object).map(int)
    hubs = _hubs(fund)

    # 資金來源：登記前 72 小時內流入的轉帳
    merged = fund.merge(regs[["wallet", "block_time"]].rename(columns={"wallet": "to_wallet", "block_time": "reg_time"}), on="to_wallet")
    window = merged[(merged["block_time"] <= merged["reg_time"]) & (merged["block_time"] >= merged["reg_time"] - FUNDING_WINDOW_SEC)]
    window_nohub = window[~window["from_wallet"].isin(hubs)]
    fanin = window_nohub.groupby("from_wallet")["to_wallet"].nunique()
    max_fanin = window_nohub.assign(fanin=window_nohub["from_wallet"].map(fanin)).groupby("to_wallet")["fanin"].max()
    price = int(data.price_wei)
    exact = window.assign(
        exact=window["amount_wei"].map(lambda a: price <= int(a) <= price + GAS_TOLERANCE_WEI)
    ).groupby("to_wallet")["exact"].any()

    first_seen = pd.concat([
        fund[["to_wallet", "block_time"]].rename(columns={"to_wallet": "wallet"}),
        fund[["from_wallet", "block_time"]].rename(columns={"from_wallet": "wallet"}),
    ]).groupby("wallet")["block_time"].min()

    feats = pd.DataFrame({"nullifier": regs["nullifier"].values, "wallet": regs["wallet"].values, "reg_time": regs["block_time"].values})
    feats["reg_delay_sec"] = (feats["reg_time"] - data.reg_start).clip(lower=0).astype(float)
    feats["funder_fanin"] = feats["wallet"].map(max_fanin).fillna(1).astype(float)
    lookback_hr = WALLET_AGE_LOOKBACK_DAYS * 24.0
    age = (feats["reg_time"] - feats["wallet"].map(first_seen)) / 3600.0
    feats["wallet_age_hr"] = age.fillna(lookback_hr).clip(lower=0, upper=lookback_hr)
    feats["funded_exact_price"] = feats["wallet"].map(exact).fillna(False).astype(bool)

    acq = data.acquisitions.sort_values("block_time").drop_duplicates("nullifier").set_index("nullifier")["block_time"]
    rel = data.releases.sort_values("block_time").drop_duplicates("nullifier").set_index("nullifier")["block_time"]
    feats["release_after_claim_hr"] = ((feats["nullifier"].map(rel) - feats["nullifier"].map(acq)) / 3600.0).astype(float)
    used = set(data.transfers["from_nullifier"]) if len(data.transfers) else set()
    feats["friend_transfer_used"] = feats["nullifier"].isin(used)

    # 轉賣訊號：把自己取得的票「全部」指定轉讓出去（自己不去），以及轉讓價比原價低多少。
    # 在本系統裡，釋出到候補池只拿得回原價、沒有利潤；黃牛的獲利方式是以 0 元或低價轉讓、在鏈下收錢。
    # 正常的「分票」是買多張、留一張自己用，不會全部轉出。
    tr = data.transfers
    out_cnt = tr.groupby("from_nullifier").size() if len(tr) else pd.Series(dtype=float)
    in_cnt = tr.groupby("to_nullifier").size() if len(tr) else pd.Series(dtype=float)
    rel_cnt = data.releases.groupby("nullifier").size() if len(data.releases) else pd.Series(dtype=float)
    acq_cnt = data.acquisitions.groupby("nullifier").size() if len(data.acquisitions) else pd.Series(dtype=float)
    n = feats["nullifier"]
    out_n = n.map(out_cnt).fillna(0)
    held_now = n.map(acq_cnt).fillna(0) + n.map(in_cnt).fillna(0) - out_n - n.map(rel_cnt).fillna(0)
    feats["gave_away_all"] = (out_n > 0) & (held_now <= 0)
    if len(tr) and price > 0:
        tp = tr["price_wei"].map(lambda v: int(v) if pd.notna(v) else price) if "price_wei" in tr else pd.Series(price, index=tr.index)
        disc = (1.0 - tp.astype(float) / price).clip(0.0, 1.0)
        feats["transfer_discount"] = n.map(disc.groupby(tr["from_nullifier"]).max()).astype(float)
    else:
        feats["transfer_discount"] = np.nan

    # 資金回收：這個錢包登記後轉出的錢，流向的錢包總共收到幾位登記者的錢
    sweeps = _sweeps(data, hubs)
    sweep_fanin = sweeps.groupby("to_wallet")["from_wallet"].nunique()
    max_sweep = sweeps.assign(fi=sweeps["to_wallet"].map(sweep_fanin)).groupby("from_wallet")["fi"].max()
    feats["sweep_fanin"] = feats["wallet"].map(max_sweep).fillna(0).astype(float)
    if data.event_started and len(data.checkins):
        tok = data.acquisitions.set_index("token_id")["nullifier"]
        checked = set(tok.reindex(data.checkins["token_id"]).dropna())
        feats["checked_in"] = feats["nullifier"].isin(checked)
    else:
        feats["checked_in"] = np.nan  # 活動尚未開始，此特徵不可用

    g = build_graph(data, hubs)
    clusters = detect_clusters(g, set(feats["wallet"]))
    feats["cluster_id"] = feats["wallet"].map(clusters).astype(int)
    size = feats.groupby("cluster_id")["nullifier"].transform("count")
    feats["cluster_size"] = size.astype(int)
    # 用中位數絕對偏差（MAD）衡量離散程度：少數成員刻意延後登記，也不會掩蓋其餘成員的同步
    spread = feats.groupby("cluster_id")["reg_delay_sec"].transform(lambda s: (s - s.median()).abs().median()).fillna(0.0)
    feats["cluster_reg_spread_sec"] = np.where(feats["cluster_size"] >= 2, spread, np.nan)
    feats["acquired"] = feats["nullifier"].isin(set(data.acquisitions["nullifier"]))
    feats["layered_funding"] = feats["wallet"].map(_layered(g, set(feats["wallet"]))).fillna(0).astype(float)
    # 分批搶購：開賣瞬間大家都在搶，「秒登記」「群組同步登記」對黃牛和真粉絲沒有區別，模型不使用這兩類訊號
    feats["rush_sale"] = bool(len(data.registrations) and (data.registrations["kind"] == "order").mean() > 0.5)
    return feats, g
