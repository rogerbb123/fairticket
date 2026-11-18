// 手續費代付：EIP-712 簽章格式必須與 contracts/lib/relay.js、合約 FairTicketRelay 一致
export const ACTION_TYPES = {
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
/** 1 領票、2 放棄中籤／退出候補、3 釋出、4 提出轉讓、5 取消轉讓、6 退票、7 提領、8 取回（C-3，a=票號、b=池中位置） */
export const KIND = { claim: 1, leaveQueue: 2, release: 3, offer: 4, cancelOffer: 5, returnTicket: 6, withdraw: 7, reclaim: 8 };
const ZERO = "0x0000000000000000000000000000000000000000";

export function makeAction(kind, { a = 0, b = 0, c = 0, to = ZERO, nonce, deadline }) {
  return { kind, a: BigInt(a), b: BigInt(b), c: BigInt(c), to, nonce: BigInt(nonce), deadline: BigInt(deadline) };
}

export function signAction(signer, { chainId, contract }, action) {
  return signer.signTypedData({ name: "FairTicket", version: "1", chainId, verifyingContract: contract }, ACTION_TYPES, action);
}

/** JSON 不能放 BigInt：轉成字串 */
export const actionJson = (action) => Object.fromEntries(Object.entries(action).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
