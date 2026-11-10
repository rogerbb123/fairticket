"""風險分數儲存：有設定 Supabase secret key 時寫入 risk_scores 表，否則存本機 JSON（ai/data/）。"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone

from .config import DATA_DIR, SUPABASE_KEY, SUPABASE_URL

log = logging.getLogger(__name__)


class Store:
    def __init__(self) -> None:
        self.sb = None
        if SUPABASE_URL and SUPABASE_KEY:
            from supabase import create_client

            self.sb = create_client(SUPABASE_URL, SUPABASE_KEY)
            log.info("風險分數存放於 Supabase")
        else:
            log.warning("未設定 SUPABASE_SECRET_KEY，風險分數改存本機 ai/data/")
        DATA_DIR.mkdir(parents=True, exist_ok=True)

    def _local(self, event_id: int, kind: str):
        return DATA_DIR / f"{kind}-{event_id}.json"

    def save(self, event_id: int, rows: list[dict], graph: dict) -> None:
        now = datetime.now(timezone.utc).isoformat()
        reviewed = {r["nullifier"]: r.get("reviewed", False) for r in self.load(event_id)}
        for r in rows:
            r["reviewed"] = reviewed.get(r["nullifier"], False)
            r["computed_at"] = now
        if self.sb:
            payload = [{
                "event_id": event_id, "nullifier": r["nullifier"], "risk_score": r["riskScore"], "level": r["level"],
                "cluster_id": r["clusterId"], "top_reasons": r["topReasons"], "explanation": r["explanation"],
                "reviewed": r["reviewed"], "computed_at": now,
            } for r in rows]
            self.sb.table("risk_scores").upsert(payload, on_conflict="event_id,nullifier").execute()
        self._local(event_id, "risk").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
        # 關係圖含錢包地址，只存在平台內部（不進 Supabase、不上鏈）
        self._local(event_id, "graph").write_text(json.dumps(graph, ensure_ascii=False), encoding="utf-8")

    def load(self, event_id: int) -> list[dict]:
        p = self._local(event_id, "risk")
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else []

    def load_graph(self, event_id: int) -> dict:
        p = self._local(event_id, "graph")
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {"nodes": [], "edges": []}

    def mark_reviewed(self, event_id: int, nullifier: str, reviewed: bool) -> bool:
        rows = self.load(event_id)
        hit = False
        for r in rows:
            if r["nullifier"] == nullifier:
                r["reviewed"] = reviewed
                hit = True
        if hit:
            self._local(event_id, "risk").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
            if self.sb:
                self.sb.table("risk_scores").update({"reviewed": reviewed}).eq("event_id", event_id).eq("nullifier", nullifier).execute()
        return hit

    # ── 轉賣貼文（AI-6）：本機 JSON 為主，Supabase social_posts 為備份 ──
    def save_post(self, event_id: int, record: dict) -> dict:
        posts = self.list_posts(event_id)
        record = {**record, "id": (max((p["id"] for p in posts), default=0) + 1), "created_at": datetime.now(timezone.utc).isoformat()}
        posts.insert(0, record)
        self._local(event_id, "posts").write_text(json.dumps(posts, ensure_ascii=False, indent=1), encoding="utf-8")
        if self.sb:
            row = {"event_id": event_id, "raw_text": record["text"], "parsed_json": {"parsed": record["parsed"], "match": record["match"]},
                   "matched_token_id": record["match"].get("tokenId")}
            try:
                self.sb.table("social_posts").insert(row).execute()
            except Exception as e:  # 舊版 schema 沒有 event_id 欄位：改放進 parsed_json
                log.warning("social_posts 寫入失敗，改用相容格式：%s", e)
                row.pop("event_id")
                row["parsed_json"]["event_id"] = event_id
                try:
                    self.sb.table("social_posts").insert(row).execute()
                except Exception as e2:
                    log.warning("social_posts 寫入失敗（只保留本機紀錄）：%s", e2)
        return record

    def list_posts(self, event_id: int) -> list[dict]:
        p = self._local(event_id, "posts")
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else []

    # ── 鏈上資料備份到 Supabase（chain_events、funding_edges）；AI 分析以本機快取為準，這裡失敗不影響功能 ──
    def mirror_chain(self, logs: list[dict], fundings: list[list], block_times: dict[int, int]) -> bool:
        if not self.sb or (not logs and not fundings):
            return True

        def iso(ts: int) -> str:
            return datetime.fromtimestamp(int(ts), tz=timezone.utc).isoformat()

        try:
            for i in range(0, len(logs), 500):
                part = logs[i:i + 500]
                self.sb.table("chain_events").upsert([{
                    "tx_hash": lg["tx"], "log_index": lg["idx"], "event_name": lg["name"],
                    "event_id": lg["args"].get("eventId"), "token_id": lg["args"].get("tokenId"),
                    "nullifier": lg["args"].get("nullifier") or lg["args"].get("toNullifier"),
                    "wallet": lg["args"].get("wallet") or lg["args"].get("buyer") or lg["args"].get("seller") or lg["args"].get("to"),
                    "block_number": lg["block"], "block_time": iso(block_times.get(lg["block"], 0)),
                    "payload": {k: (str(v) if isinstance(v, int) and abs(v) > 2**53 else v) for k, v in lg["args"].items()},
                } for lg in part], on_conflict="tx_hash,log_index").execute()
            for i in range(0, len(fundings), 500):
                part = fundings[i:i + 500]
                self.sb.table("funding_edges").upsert([{
                    "from_wallet": f[0], "to_wallet": f[1], "amount": f[2], "block_time": iso(f[3]), "tx_hash": f[4] if len(f) > 4 else None,
                } for f in part], on_conflict="tx_hash").execute()
            return True
        except Exception as e:
            log.warning("鏈上資料備份到 Supabase 失敗（不影響分析；請確認已執行最新的 schema.sql）：%s", e)
            return False
