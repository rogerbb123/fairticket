// 分批搶購的自動結算：定時找出「最早一個已結束、尚未結算」的批次並呼叫 settleBatch。
// settleBatch 任何人都能呼叫、結果由鏈上亂數決定，這裡只是代付手續費，讓粉絲不用等也不用自己按。
// 需要一把有少量 MEC 的金鑰（KEEPER_KEY）；本機鏈預設使用 Hardhat 公開測試帳號 #19。
const { Wallet, HDNodeWallet, Contract, NonceManager } = require("ethers");

const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const MODE_BATCH = 1n;
const STATUS_CANCELLED = 5n;

function keeperWallet(key, chainId) {
  if (key) return new Wallet(key);
  if (chainId === 31337) return HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, "m/44'/60'/0'/0/19");
  return null;
}

/**
 * 建立結算機器人。tick() 處理一輪，start() 每 intervalMs 執行一次。
 * 每場活動先用 staticCall 試算，會失敗（批次還沒結束、沒有訂單）就不送交易，避免浪費手續費。
 */
function createKeeper({ provider, contractAddress, abi, wallet, signer: shared, intervalMs = 3000, steps = 40, log = console }) {
  // 與代付共用同一個 NonceManager，避免兩邊同時送交易時流水號衝突
  const signer = shared || new NonceManager(wallet.connect(provider));
  const ft = new Contract(contractAddress, abi, signer);
  const batchEvents = new Map(); // eventId => 是否為分批搶購（售票方式建立後不會變）
  let running = false;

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
    const tx = await ft.settleBatch(id, steps);
    await tx.wait();
    return true;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const n = Number(await ft.nextEventId());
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

module.exports = { createKeeper, keeperWallet, MODE_BATCH, STATUS_CANCELLED };
