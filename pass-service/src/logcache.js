// 共用合約日誌快取；尚未確認的尾段只供當次查詢，不寫入快取。
const hex = (n) => `0x${n.toString(16)}`;
const number = (v) => typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
const order = (a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
function unique(logs) {
  const seen = new Map();
  for (const item of logs) seen.set(`${Number(item.blockNumber)}:${Number(item.logIndex)}`, item);
  return [...seen.values()].sort(order);
}
function matches(topics, actual) {
  return topics.length <= actual.length && topics.every((topic, i) => {
    const equal = (value) => value === null || (typeof value === "string" && value.toLowerCase() === actual[i]?.toLowerCase());
    return Array.isArray(topic) ? topic.length === 0 || topic.some(equal) : equal(topic);
  });
}

function createLogCache({ rpc, address, fromBlock, step = 9000, pollMs = 4000, confirmations = 12, log = console }) {
  const from = Number(fromBlock);
  if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(step) || step < 1 ||
      !Number.isSafeInteger(confirmations) || confirmations < 0 || !Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error("鏈上紀錄快取參數無效");
  }
  let syncedTo = from - 1, target = null, logs = [], stopped = false, timer, announced = false, id = 0;
  const ready = () => target !== null && target - syncedTo <= step;
  async function call(method, params = []) {
    const response = await rpc({ jsonrpc: "2.0", id: ++id, method, params });
    if (!response || response.error || response.result === undefined) throw new Error("鏈上紀錄節點回應失敗");
    return response.result;
  }
  async function height() {
    const value = number(await call("eth_blockNumber"));
    if (value === null) throw new Error("鏈上區塊高度無效");
    return value;
  }
  async function read(filter) {
    const result = await call("eth_getLogs", [filter]);
    if (!Array.isArray(result)) throw new Error("鏈上紀錄格式無效");
    return result;
  }
  async function sync() {
    try {
      target = await height() - confirmations;
      while (!stopped && syncedTo < target) {
        const end = Math.min(syncedTo + step, target);
        const batch = await read({ address, fromBlock: hex(syncedTo + 1), toBlock: hex(end) });
        if (stopped) return;
        logs = unique([...logs, ...batch]);
        syncedTo = end;
      }
      if (!stopped && !announced) {
        announced = true;
        log.info?.(`[logs] 已同步到區塊 ${syncedTo}，共 ${logs.length} 筆`);
      }
    } catch {
      log.warn?.("[logs] 鏈上紀錄同步失敗，下一輪再試");
    } finally {
      if (!stopped) {
        timer = setTimeout(sync, pollMs);
        timer.unref?.();
      }
    }
  }
  log.info?.(`[logs] 鏈上紀錄快取：從區塊 ${from} 開始同步`);
  void sync();
  return {
    status: () => ({ ready: ready(), from, syncedTo, count: logs.length }),
    stop() { stopped = true; clearTimeout(timer); },
    async query(filter) {
      if (!ready() || !filter || typeof filter !== "object" || "blockHash" in filter) return null;
      const addresses = Array.isArray(filter.address) ? filter.address : [filter.address];
      if (!addresses.length || !addresses.every((a) => typeof a === "string" && a.toLowerCase() === address.toLowerCase())) return null;
      const topics = filter.topics ?? [];
      if (!Array.isArray(topics) || topics.some((t) => t !== null && typeof t !== "string" &&
          !(Array.isArray(t) && t.every((v) => v === null || typeof v === "string")))) return null;
      try {
        const isLatest = (v) => v === undefined || v === "latest" || v === "pending";
        const latest = isLatest(filter.fromBlock) || isLatest(filter.toBlock) ? await height() : null;
        const block = (v) => isLatest(v) ? latest : v === "earliest" ? 0 : number(v);
        const start = block(filter.fromBlock), end = block(filter.toBlock);
        if (start === null || end === null || start < from || end < start) return null;
        // 固定本次快照，避免背景同步在尾段請求期間改變分界。
        const boundary = syncedTo;
        const tailStart = Math.max(start, boundary + 1);
        if (end - tailStart + 1 > step) return null;
        const result = logs.filter((item) => Number(item.blockNumber) >= start && Number(item.blockNumber) <= end && matches(topics, item.topics || []));
        const tail = end >= tailStart ? await read({ ...filter, fromBlock: hex(tailStart), toBlock: hex(end) }) : [];
        return unique([...result, ...tail]);
      } catch {
        return null;
      }
    },
  };
}
module.exports = { createLogCache };
