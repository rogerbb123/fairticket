"""評估（規格書 13.5）：比較「只用規則／只用孤立森林／只用關係圖／三者合成」。

用法：
  python -m fairticket_ai.evaluate                 # 模擬情境離線重播（預設 200 正常＋20 人頭）
  python -m fairticket_ai.evaluate --seeds 10      # 換 10 組隨機種子，報告平均與最差
  python -m fairticket_ai.evaluate --chain         # 讀本機鏈上的活動 #1，對照 sim-truth
  python -m fairticket_ai.evaluate --mode both --seeds 5 --json ../web/src/data/ai-eval.json   # 輸出給後台「模型評估」圖表
"""
from __future__ import annotations

import argparse
import json

import numpy as np
import pandas as pd

from .config import DEPLOY_DIR
from .features import build_features
from .models import HIGH, score
from .simulate import generate_scenario, offline_replay


def metrics(pred: pd.Series, truth: pd.Series) -> dict:
    tp = int((pred & truth).sum())
    fp = int((pred & ~truth).sum())
    fn = int((~pred & truth).sum())
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * p * r / (p + r) if p + r else 0.0
    return {"precision": p, "recall": r, "f1": f1, "flagged": tp + fp}


def evaluate_scored(s: pd.DataFrame, truth: pd.Series) -> dict:
    return {
        "只用規則": metrics(s["baseline_rule"], truth),
        "只用孤立森林": metrics(s["iforest_flag"], truth),
        "只用關係圖": metrics(s["cluster_risk"] >= 0.5, truth),
        "三者合成": metrics(s["risk_score"] >= HIGH, truth),
    }


def false_positive_groups(s: pd.DataFrame, roles: dict) -> dict:
    """容易誤判的正常群體各被標成高風險幾人"""
    r = s["wallet"].map(roles)
    out = {}
    for role in ("club", "friends", "company", "solo", "normal"):
        m = r == role
        out[role] = {"total": int(m.sum()), "high": int((m & (s["level"] == "high")).sum()), "medium": int((m & (s["level"] == "medium")).sum())}
    return out


def print_table(results: dict) -> None:
    print(f"{'方法':<10}{'精確率':>8}{'召回率':>8}{'F1':>8}{'標記數':>8}")
    for name, m in results.items():
        print(f"{name:<10}{m['precision']:>9.2%}{m['recall']:>9.2%}{m['f1']:>9.2%}{m['flagged']:>8d}")


def run_offline(seeds: int, mode: str = "lottery") -> dict:
    all_results = []
    fp_first: dict = {}
    label = "分批搶購" if mode == "batch" else "抽選"
    print(f"══ 售票方式：{label} ══")
    for k in range(seeds):
        sc = generate_scenario(seed=42 + k, mode=mode)
        data = offline_replay(sc, seed=7 + k)
        feats, _ = build_features(data)
        s = score(feats)
        truth = s["wallet"].map(data.truth).astype(bool)
        res = evaluate_scored(s, truth)
        all_results.append(res)
        if k == 0:
            print("── 預設情境（seed=42）：200 位正常用戶（含社團、朋友、公司福委會、熱血單人粉絲）＋1 個 20 人集團 ──")
            print_table(res)
            fp_first = false_positive_groups(s, data.roles)
            print("\n容易誤判群體：", json.dumps(fp_first, ensure_ascii=False))
    if seeds > 1:
        print(f"\n── {seeds} 組隨機情境的平均（最差） ──")
        print(f"{'方法':<10}{'精確率':>14}{'召回率':>14}{'F1':>14}")
        for name in all_results[0]:
            p = [r[name]["precision"] for r in all_results]
            rc = [r[name]["recall"] for r in all_results]
            f1 = [r[name]["f1"] for r in all_results]
            print(f"{name:<10}{np.mean(p):>8.1%}({min(p):.0%}){np.mean(rc):>8.1%}({min(rc):.0%}){np.mean(f1):>8.1%}({min(f1):.0%})")
    print("\n注意：以上為模擬資料上的成效，不代表真實世界的準確度。")
    methods = []
    for name in all_results[0]:
        col = {k: [r[name][k] for r in all_results] for k in ("precision", "recall", "f1")}
        methods.append({"name": name, **{k: round(float(np.mean(v)), 4) for k, v in col.items()},
                        **{f"min_{k}": round(float(min(v)), 4) for k, v in col.items()}})
    return {"label": label, "seeds": seeds, "methods": methods, "falsePositiveGroups": fp_first}


def run_chain() -> None:
    from .indexer import load_event_data

    truth_doc = json.loads((DEPLOY_DIR / "sim-truth.localhost.json").read_text(encoding="utf-8"))
    data = load_event_data(int(truth_doc["eventId"]))
    feats, _ = build_features(data)
    s = score(feats)
    wallets = truth_doc["wallets"]
    truth = s["wallet"].map(lambda w: wallets.get(w, {}).get("isScalper", False)).astype(bool)
    roles = {w: v["role"] for w, v in wallets.items()}
    print(f"── 本機鏈活動 #{data.event_id}：{len(s)} 位登記者 ──")
    print_table(evaluate_scored(s, truth))
    print("\n容易誤判群體：", json.dumps(false_positive_groups(s, roles), ensure_ascii=False))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seeds", type=int, default=1)
    ap.add_argument("--chain", action="store_true")
    ap.add_argument("--mode", choices=["lottery", "batch", "both"], default="lottery", help="模擬的售票方式")
    ap.add_argument("--json", help="把結果寫成 JSON（供後台圖表使用）")
    args = ap.parse_args()
    if args.chain:
        run_chain()
    else:
        out = {}
        for m in (["lottery", "batch"] if args.mode == "both" else [args.mode]):
            out[m] = run_offline(args.seeds, m)
            print()
        if args.json:
            from datetime import date
            from pathlib import Path
            doc = {"generated": date.today().isoformat(),
                   "scenario": "每組情境 200 位正常用戶（含社團、朋友、公司福委會、熱血單人粉絲）＋1 個 20 人集團",
                   "note": "模擬資料上的成效，不代表真實世界的準確度", "modes": out}
            Path(args.json).parent.mkdir(parents=True, exist_ok=True)
            Path(args.json).write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"已寫入 {args.json}")


if __name__ == "__main__":
    main()
