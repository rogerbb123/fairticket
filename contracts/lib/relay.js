// 代付（FairTicketRelay.execute）的 EIP-712 簽章格式。web/src/lib/relay.js、pass-service 必須一致。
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
/** kind：1 領票、2 放棄中籤／退出候補、3 釋出、4 提出轉讓、5 取消轉讓、6 退票、7 提領、8 取回（C-3，a=票號、b=池中位置） */
const KIND = { claim: 1, leaveQueue: 2, release: 3, offer: 4, cancelOffer: 5, returnTicket: 6, withdraw: 7, reclaim: 8 };
const ZERO = "0x0000000000000000000000000000000000000000";

const domainOf = (chainId, contract) => ({ name: "FairTicket", version: "1", chainId, verifyingContract: contract });

/** 組出 Action（未填的欄位為 0） */
function makeAction(kind, { a = 0, b = 0, c = 0, to = ZERO, nonce, deadline }) {
  return { kind, a: BigInt(a), b: BigInt(b), c: BigInt(c), to, nonce: BigInt(nonce), deadline: BigInt(deadline) };
}

async function signAction(signer, { chainId, contract }, action) {
  return signer.signTypedData(domainOf(chainId, contract), ACTION_TYPES, action);
}

module.exports = { ACTION_TYPES, KIND, domainOf, makeAction, signAction };
