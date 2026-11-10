const { JsonRpcProvider, Contract, FetchRequest } = require("ethers");

const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS || 10000);

/** 是否可以安全重試：送交易不重試（第一次可能其實已送達，重送會得到「nonce 太低」之類的誤導錯誤） */
function retryable(body) {
  const calls = Array.isArray(body) ? body : [body];
  return !calls.some((c) => c?.method === "eth_sendRawTransaction");
}

function createChain({ rpcUrl, contractAddress, abi, deployBlock = 0, timeoutMs = RPC_TIMEOUT_MS, fetchImpl = fetch }) {
  const req = new FetchRequest(rpcUrl);
  req.timeout = timeoutMs;
  const provider = new JsonRpcProvider(req, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const contract = contractAddress && abi.length ? new Contract(contractAddress, abi, provider) : null;
  let cachedChainId = null;
  return {
    provider,
    contractAddress,
    async chainId() {
      if (cachedChainId == null) cachedChainId = Number((await provider.getNetwork()).chainId);
      return cachedChainId;
    },
    async latestBlock() {
      return provider.getBlock("latest");
    },
    async getOrganizer(eventId) {
      if (!contract) throw Object.assign(new Error("尚未部署合約"), { code: "CHAIN_UNAVAILABLE" });
      const [info] = await contract.getEventInfo(eventId);
      return info.organizer;
    },
    /** 這張票被主辦方取消的紀錄（TicketRevoked）：{ wallet, reasonCode } 或 null */
    async findRevocation(eventId, tokenId) {
      if (!contract) throw Object.assign(new Error("尚未部署合約"), { code: "CHAIN_UNAVAILABLE" });
      const latest = await provider.getBlockNumber();
      const filter = contract.filters.TicketRevoked(eventId, tokenId);
      for (let start = Number(deployBlock) || 0; start <= latest; start += 9000) {
        const logs = await contract.queryFilter(filter, start, Math.min(start + 8999, latest));
        if (logs.length) return { wallet: logs[0].args.wallet, reasonCode: Number(logs[0].args.reasonCode) };
      }
      return null;
    },
    async isGate(eventId, wallet) {
      if (!contract) throw Object.assign(new Error("尚未部署合約"), { code: "CHAIN_UNAVAILABLE" });
      return contract.isGate(eventId, wallet);
    },
    retryable,
    /** 轉發原始 JSON-RPC；逾時或節點 5xx 時丟出錯誤，由呼叫端決定是否重試 */
    async rpc(body) {
      const res = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 500) throw new Error(`RPC HTTP ${res.status}`);
      return res.json();
    },
  };
}

module.exports = { createChain, retryable };
