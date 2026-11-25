// 手續費代付：粉絲簽好 EIP-712 的操作（合約 FairTicketRelay.execute），由平台錢包送出並付手續費。
// 只代送合約允許的 8 種（C-3）「不涉及付款」的操作；先試算（staticCall），確定會成功才送，避免浪費手續費。
const { Contract, verifyTypedData, getAddress } = require("ethers");
const { send } = require("./gas");

const ACTION_TYPES = {
  Action: [
    { name: "kind", type: "uint8" },
    { name: "a", type: "uint256" },
    { name: "b", type: "uint256" },
    { name: "c", type: "uint256" },
    { name: "to", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const MAX_DEADLINE_SEC = 3600; // 簽章最長有效 1 小時

/** 把前端送來的 JSON 轉成合約用的 Action；格式不對回傳 null */
function parseAction(raw) {
  try {
    const big = (v) => {
      if (typeof v !== "string" && typeof v !== "number") throw new Error("type");
      const n = BigInt(v);
      if (n < 0n || n >= 2n ** 256n) throw new Error("range");
      return n;
    };
    const kind = Number(raw.kind);
    if (!Number.isInteger(kind) || kind < 1 || kind > 8) return null;
    return { kind, a: big(raw.a), b: big(raw.b), c: big(raw.c), to: getAddress(raw.to), nonce: big(raw.nonce), deadline: big(raw.deadline) };
  } catch {
    return null;
  }
}

/** 回推簽章者（與合約相同的網域：name FairTicket、version 1、主合約地址） */
function recoverSigner(action, sig, { chainId, contract }) {
  return verifyTypedData({ name: "FairTicket", version: "1", chainId, verifyingContract: contract }, ACTION_TYPES, action, sig);
}

/**
 * @param signer 平台錢包（NonceManager，與自動結算共用，避免流水號衝突）
 */
function createRelayer({ signer, contractAddress, abi }) {
  const ft = new Contract(contractAddress, abi, signer);
  return {
    address: signer.signer?.address || null,
    async execute(action, sig) {
      try {
        await ft.execute.staticCall(action, sig);
      } catch (e) {
        let name = null;
        try {
          name = ft.interface.parseError(e.data || e.info?.error?.data)?.name;
        } catch {
          /* 不是合約錯誤 */
        }
        throw Object.assign(new Error(name || "試算失敗"), { code: "RELAY_REJECTED", revert: name });
      }
      const tx = await send(ft.execute, [action, sig]); // 手續費額度多留 50%（gas.js）
      const rc = await tx.wait();
      return { txHash: rc.hash, block: rc.blockNumber };
    },
  };
}

module.exports = { createRelayer, parseAction, recoverSigner, ACTION_TYPES, MAX_DEADLINE_SEC };
