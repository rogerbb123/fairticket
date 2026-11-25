// 紅隊演練的人頭名單（DM-3）：開獎後依手法自動領票、釋出或 0 元指定轉讓（真實的黃牛一定會領票轉賣，主辦方才有票可以取消）。
// 名單寫進 deployments/sybil-crews.<網路>.json，服務重開後繼續處理；檔案不含私鑰：人頭與買家的私鑰由通行證簽章金鑰推導。
// 每個人頭依階段前進：registered →（開獎）won／lost → claimed →（0 元轉讓才有）offered → done；失敗重試 MAX_TRIES 次後 failed。
const fs = require("fs");
const path = require("path");
const { AbiCoder, keccak256 } = require("ethers");

const MAX_TRIES = 3;
const OPEN = new Set(["registered", "won", "claimed", "offered"]);
// 開獎後要做的事：exchange_noise／sweep_ring 領票後立刻釋出，offchain_mules 0 元指定轉讓給買家，其他只領票
const AFTER = { exchange_noise: "release", sweep_ring: "release", offchain_mules: "gift" };

/** 演練錢包的私鑰：由簽章金鑰、部署代號、活動、角色與序號推導（同一場同一序號永遠是同一個錢包） */
function crewKey(secretKey, deploymentId, eventId, role, index) {
  return keccak256(AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "string", "string", "uint256", "string", "uint256"],
    [secretKey, "FairTicket 紅隊演練", String(deploymentId), eventId, role, index],
  ));
}

/** 名單存放：file 為 null 時只放記憶體（測試用）；部署代號不同（本機鏈重新部署）就當作空的 */
function crewStore(file, deploymentId) {
  let data = { deploymentId: String(deploymentId), events: {} };
  if (file && fs.existsSync(file)) {
    try {
      const d = JSON.parse(fs.readFileSync(file, "utf8"));
      if (d.deploymentId === data.deploymentId && d.events) data = d;
    } catch {
      /* 檔案壞掉就重來，只影響之後的自動領票 */
    }
  }
  return {
    get: (eventId) => data.events[eventId] || null,
    set(eventId, rec) {
      data.events[eventId] = rec;
    },
    entries: () => Object.entries(data.events).map(([id, rec]) => [Number(id), rec]),
    save() {
      if (!file) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
      fs.renameSync(tmp, file);
    },
  };
}

const newRecord = (tactic) => ({ tactic, after: AFTER[tactic] || "claim", next: 0, state: "waiting", funder: null, collector: null, txs: [], members: [] });

/** 演練是否還有事要做（開獎前等待，或開獎後還有人頭沒處理完） */
const unfinished = (rec) => rec.state === "waiting" || rec.state === "processing";

/**
 * 處理一場演練一輪。ops：
 * status() → 活動狀態（4 已開獎、5 已取消）；positions() → Map(小寫地址 → 開獎後在佇列的位置，只含中籤且未領的)；
 * claim(m, position) → tokenId；release(m, tokenId)；offer(m, tokenId)；accept(m, tokenId)
 */
async function stepCrew(rec, ops, save) {
  if (!unfinished(rec)) return;
  const st = await ops.status();
  if (st === 5) {
    rec.state = "cancelled";
    return save();
  }
  if (st !== 4) return;
  let where = null;
  if (rec.state === "waiting") {
    where = await ops.positions();
    for (const m of rec.members) if (m.stage === "registered") m.stage = where.has(m.address.toLowerCase()) ? "won" : "lost";
    rec.state = "processing";
    save();
  }
  for (const m of rec.members) {
    if (!OPEN.has(m.stage)) continue;
    try {
      if (m.stage === "won") {
        where ??= await ops.positions();
        const pos = where.get(m.address.toLowerCase());
        if (pos === undefined) throw new Error("開獎後的佇列裡找不到這個人頭");
        m.tokenId = String(await ops.claim(m, pos));
        m.stage = "claimed";
        save();
      }
      if (m.stage === "claimed") {
        if (rec.after === "release") await ops.release(m, BigInt(m.tokenId));
        if (rec.after === "gift") await ops.offer(m, BigInt(m.tokenId));
        m.stage = rec.after === "gift" ? "offered" : "done";
        save();
      }
      if (m.stage === "offered") {
        await ops.accept(m, BigInt(m.tokenId));
        m.stage = "done";
        save();
      }
      delete m.error;
    } catch (e) {
      m.tries = (m.tries || 0) + 1;
      m.error = String(e.shortMessage || e.message || e).slice(0, 160);
      if (m.tries >= MAX_TRIES) m.stage = "failed";
      save();
    }
  }
  if (!rec.members.some((m) => OPEN.has(m.stage))) {
    rec.state = "done";
    save();
  }
}

/** 給前端看的摘要（不含私鑰） */
function summarize(rec) {
  if (!rec || !rec.members.length) return null;
  const n = (s) => rec.members.filter((m) => m.stage === s).length;
  return {
    tactic: rec.tactic,
    after: rec.after,
    state: rec.state,
    count: rec.members.length,
    lost: n("lost"),
    won: rec.members.length - n("registered") - n("lost"),
    done: n("done"),
    failed: n("failed"),
    funder: rec.funder,
    collector: rec.collector,
    txs: rec.txs.slice(0, 1),
  };
}

module.exports = { crewKey, crewStore, newRecord, stepCrew, summarize, unfinished, MAX_TRIES };
