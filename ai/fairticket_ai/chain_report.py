"""只讀的鏈上風險報告：同步目前網路（FT_NETWORK）的合約資料，對每場活動跑 AI，印出風險分布。

不送任何交易、不需要私鑰。用法（工作目錄 ai/）：

    FT_NETWORK=metestnetdemo ME_EVM_RPC_URL=https://beta-hub-8545.explorer-testnet.me \
    KNOWN_EXCHANGE_WALLETS=<發幣／資金來源錢包> python -m fairticket_ai.chain_report [--json 輸出檔]

輸出只有錢包前 8 碼、分數、群組與說明；不輸出匿名代號或 ME ID。
2026-11-18 用它重跑了測試網體驗合約的攻擊重播（docs/AI評估報告.md 第 9 節）。
"""
import argparse
import collections
import json
import time

from . import indexer
from .pipeline import run


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", help="把每場的結果寫成 JSON")
    ap.add_argument("--max-events", type=int, default=200)
    args = ap.parse_args()

    t0 = time.time()
    while True:
        st = indexer.sync(budget=20000)
        print(f"同步：事件 {st['logs']}、轉帳 {st['fundings']}、尚未掃描 {st['behind']} 塊（{time.time() - t0:.0f} 秒）", flush=True)
        if st["behind"] == 0:
            break

    out = {}
    for eid in range(1, args.max_events + 1):
        if int(indexer.get_event_params(eid)["organizer"], 16) == 0:
            break
        rows, _ = run(indexer.load_event_data(eid), use_llm=False)
        levels = collections.Counter(r["level"] for r in rows)
        high_groups = collections.Counter(r["clusterSize"] for r in rows if r["level"] == "high")
        print(f"\n活動 #{eid}：{len(rows)} 位登記者，等級分布 {dict(levels)}")
        if high_groups:
            print("  高風險所屬群組（群組人數：其中高風險人數）", dict(high_groups))
        for r in rows:
            if r["level"] != "low":
                print(f"  {r['riskScore']:>3} {r['level']:<6} {r['wallet'][:8]} 群組 {r['clusterSize']} 人｜{r['explanation']}")
        out[eid] = {"registrants": len(rows), "levels": dict(levels),
                    "flagged": [{"wallet": r["wallet"], "riskScore": r["riskScore"], "level": r["level"],
                                 "clusterSize": r["clusterSize"], "explanation": r["explanation"]}
                                for r in rows if r["level"] != "low"]}
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"\n完成，用時 {time.time() - t0:.0f} 秒")


if __name__ == "__main__":
    main()
