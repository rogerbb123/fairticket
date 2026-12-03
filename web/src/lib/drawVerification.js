import { isHexString, keccak256, ZeroAddress } from "ethers";
import { allocate, computeRandomness, NONE, shuffle } from "./signing.js";

const failure = (code, message) => ({ status: "failed", code, message });
const unavailable = (code, message) => ({ status: "unavailable", code, message });
const sameHex = (a, b) => a.toLowerCase() === b.toLowerCase();

// 所有讀取共用同一個區塊高度，包含日誌上限。
async function readLogs(contract, filter, from, through) {
  if (from > through) return [];
  try { return await contract.queryFilter(filter, from, through); }
  catch { /* 快取尚未備妥或節點拒絕，沿用分段查詢。 */ }
  const logs = [];
  for (let start = from; start <= through; start += 9000) {
    logs.push(...await contract.queryFilter(filter, start, Math.min(start + 8999, through)));
  }
  return logs;
}

export async function verifyDraw({ contract, provider, eventId, fromBlock = 0, chainId }) {
  try {
    // Ask the RPC directly. A provider configured with staticNetwork can report an assumed network.
    if (chainId == null || BigInt(await provider.send("eth_chainId", [])) !== BigInt(chainId)) {
      return unavailable("chain", "RPC 的鏈 ID 與預期部署不符，無法驗證。");
    }
    const height = await provider.getBlockNumber();
    const overrides = { blockTag: height };
    const [info, effective] = await contract.getEventInfo(eventId, overrides);
    if (info.organizer === ZeroAddress || Number(info.mode) !== 0) {
      return unavailable("activity", "找不到可驗證的抽選活動。");
    }
    const state = Number(effective);
    if (state === 5) return unavailable("cancelled", "活動已取消，無法驗證完整開獎結果。");
    if (state < 3) return { status: "unrevealed", message: "主辦方尚未公開種子。" };
    if (state === 3) return { status: "drawing", message: "種子已公開，抽選尚未完成。" };
    if (state !== 4) return unavailable("status", "無法確認抽選狀態。");

    const firstBlock = Number(fromBlock);
    const drawBlock = Number(info.drawBlock);
    const count = Number(info.drawCursor);
    const [reveals, registrations, lateJoins, zones, queueLength] = await Promise.all([
      readLogs(contract, contract.filters.SeedRevealed(eventId), drawBlock, height),
      readLogs(contract, contract.filters.Registered(eventId), firstBlock, drawBlock),
      readLogs(contract, contract.filters.QueueJoined(eventId), drawBlock, height),
      contract.getZones(eventId, overrides),
      contract.queueLength(eventId, 0, overrides),
    ]);
    if (reveals.length !== 1) return unavailable("reveal", "缺少唯一的種子揭露紀錄。");
    const { seed, blockHash, randomness } = reveals[0].args;
    if (!sameHex(keccak256(seed), info.seedCommit)) return failure("commitment", "公開種子與承諾不符。");

    const block = await provider.getBlock(drawBlock).catch(() => null);
    if (!isHexString(block?.hash, 32)) return unavailable("block", "無法取得開獎區塊雜湊。");
    if (!sameHex(block.hash, blockHash)) return failure("block-hash", "揭露事件的區塊雜湊與 RPC 回傳不符。");
    const computedRandomness = computeRandomness(seed, block.hash);
    if (!sameHex(computedRandomness, randomness) || !sameHex(computedRandomness, info.randomness)) {
      return failure("randomness", "重算亂數與事件或合約儲存的亂數不符。");
    }

    const original = registrations.map(({ args }) => ({
      position: Number(args.position), wallet: args.wallet, nullifier: args.nullifier,
      pref1: Number(args.pref1), pref2: Number(args.pref2),
    })).sort((a, b) => a.position - b.position);
    // At Drawn the cursor is the original entrant count, even if the queue later grows.
    if (original.length !== count || original.some((entry, i) => entry.position !== i)) {
      return unavailable("registrations", "原始登記事件缺漏，或登記位置有重複或缺號。");
    }
    const latePositions = lateJoins.map(({ args }) => Number(args.position)).sort((a, b) => a - b);
    if (Number(queueLength) !== count + latePositions.length || latePositions.some((pos, i) => pos !== count + i)) {
      return unavailable("queue-length", "鏈上隊列長度與原始登記及後加候補紀錄不符。");
    }
    if (!zones.length || zones.length !== Number(info.zoneCount)) {
      return unavailable("zones", "票區資料不足。");
    }

    const order = shuffle(original, computedRandomness);
    const alloc = allocate(order, zones.map((zone) => Number(zone.supply)));
    const pageSize = 500;
    for (let offset = 0; offset < count; offset += pageSize) {
      const limit = Math.min(pageSize, count - offset);
      const queue = await contract.getQueue(eventId, 0, offset, limit, overrides);
      if (queue.length !== limit) return unavailable("queue-length", "鏈上隊列分頁長度不足或不符。");
      for (const [index, entry] of queue.entries()) {
        const expected = order[offset + index];
        if (!sameHex(entry.wallet, expected.wallet) || !sameHex(entry.nullifier, expected.nullifier) ||
            Number(entry.pref1) !== expected.pref1 || Number(entry.pref2) !== expected.pref2) {
          return failure("order", "重算的登記順序或登記資料與鏈上隊列不符。");
        }
        if (Number(entry.assigned) !== alloc[offset + index]) {
          return failure("allocation", "重算的志願配位與鏈上隊列不符。");
        }
      }
    }
    const winners = alloc.filter((zone) => zone !== NONE).length;
    if (winners !== Number(info.winners)) {
      return failure("allocation", "重算的中籤人數與鏈上紀錄不符。");
    }
    return {
      status: "verified", message: "驗證通過：種子、區塊雜湊、亂數、順序與志願配位均一致。",
      seed, seedCommit: info.seedCommit, chainBlockHash: block.hash, drawBlock, randomness: computedRandomness,
      order, alloc, winners, waitlist: count - winners, lateJoins: latePositions.length,
    };
  } catch {
    return unavailable("rpc", "無法取得足夠的鏈上證據，請確認 RPC 與部署設定後重試。");
  }
}
