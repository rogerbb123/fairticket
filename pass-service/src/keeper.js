// 分批搶購的自動結算：定時找出「最早一個已結束、尚未結算」的批次並呼叫 settleBatch。
// settleBatch 任何人都能呼叫、結果由鏈上亂數決定，這裡只是代付手續費，讓粉絲不用等也不用自己按。
// 候補池配對（TR-4）：釋出、退票時合約只自動往下看 20 位候補；前面有一長串已退出或志願不符的人時，
// 票會留在池中。keeper 每隔 matchEvery 輪檢查一次，有票在等而且候補名單還沒看完就呼叫 matchPool。
// 需要一把有少量 MEC 的金鑰（KEEPER_KEY）；本機鏈預設使用 Hardhat 公開測試帳號 #19。
const { Wallet, HDNodeWallet, Contract, NonceManager } = require("ethers");
const { send } = require("./gas");

const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const MODE_BATCH = 1n;
const STATUS_CANCELLED = 5n;
const STATUS_DRAWN = 4n;

function keeperWallet(key, chainId) {
  if (key) return new Wallet(key);
  if (chainId === 31337) return HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, "m/44'/60'/0'/0/19");
  return null;
}

/**
 * 建立結算機器人。tick() 處理一輪，start() 每 intervalMs 執行一次。
 * 每場活動先用 staticCall 試算，會失敗（批次還沒結束、沒有訂單）就不送交易，避免浪費手續費。
 */
function createKeeper({ provider, contractAddress, abi, wallet, signer: shared, intervalMs = 3000, steps = 40, matchEvery = 10, matchSteps = 100, log = console }) {
  // 與代付共用同一個 NonceManager，避免兩邊同時送交易時流水號衝突
  const signer = shared || new NonceManager(wallet.connect(provider));
  const ft = new Contract(contractAddress, abi, signer);
  const batchEvents = new Map(); // eventId => 是否為分批搶購（售票方式建立後不會變）
  let running = false;
  let ticks = 0;

  async function isBatch(id) {
    if (!batchEvents.has(id)) {
      const [info] = await ft.getEventInfo(id);
      batchEvents.set(id, info.mode === MODE_BATCH);
    }
    return batchEvents.get(id);
  }

  async function settleOne(id) {
    const [s, len] = await Promise.all([ft.settlement(id), ft.ordersLength(id)]);
    if (s.cursor >= len) return false;
    try {
      await ft.settleBatch.staticCall(id, steps);
    } catch {
      return false; // 這一批還沒結束，或錨定後還在等下一個區塊
    }
    const tx = await send(ft.settleBatch, [id, steps]); // 手續費額度多留 50%（gas.js）
    await tx.wait();
    return true;
  }

  /** 這場活動有沒有「池中有票（或抽選有未售出席次）而且候補名單還沒看完」的票區；有就呼叫 matchPool */
  async function matchOne(id, now) {
    const [info, status] = await ft.getEventInfo(id);
    if (status !== STATUS_DRAWN || now >= Number(info.startTime)) return false;
    const lottery = info.mode !== MODE_BATCH;
    let did = false;
    // 一次讀出全部票區（大型場館可能有兩百多區，不要一區問四次）；抽選的候補名單都在票區 0
    const [lens, heads, pendings, unsolds] = await ft.zoneQueues(id);
    for (let z = 0; z < Number(info.zoneCount); z++) {
      const pending = pendings[z], unsold = unsolds[z], head = heads[z], len = lens[lottery ? 0 : z];
      if ((pending === 0n && unsold === 0n) || head >= len) continue;
      const tx = await send(ft.matchPool, [id, z, matchSteps]);
      await tx.wait();
      log.info?.(`[keeper] 活動 ${id} 票區 ${z} 候補配對一步`);
      did = true;
    }
    return did;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const n = Number(await ft.nextEventId());
      if (ticks++ % matchEvery === 0) {
        const now = (await provider.getBlock("latest")).timestamp;
        for (let id = 1; id < n; id++) await matchOne(id, now);
      }
      for (let id = 1; id < n; id++) {
        if (!(await isBatch(id))) continue;
        // 同一場可能積了好幾批：最多連續處理 5 次
        for (let k = 0; k < 5; k++) {
          if (!(await settleOne(id))) break;
          log.info?.(`[keeper] 活動 ${id} 結算一步`);
        }
      }
    } catch (e) {
      signer.reset();
      log.warn?.(`[keeper] 結算失敗：${e.shortMessage || e.message}`);
    } finally {
      running = false;
    }
  }

  return {
    address: wallet.address,
    tick,
    start() {
      const t = setInterval(tick, intervalMs);
      t.unref?.();
      return t;
    },
  };
}

module.exports = { createKeeper, keeperWallet, MODE_BATCH, STATUS_CANCELLED, STATUS_DRAWN };
