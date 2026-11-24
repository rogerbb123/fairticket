// ME 區塊瀏覽器的交易連結（2026-11-24 實測）。
// EVM 交易在 ME Hub 上被包成一筆 MsgEthereumTx，瀏覽器只認外層（Cosmos）交易編號，用 0x 交易編號查會顯示找不到頁面。
// 外層編號＝該區塊裡那筆交易原始位元組的 SHA-256（大寫十六進位）。
// 注意：EVM 呼叫被合約拒絕時，外層交易仍是「Status: Success」，拒絕紀錄在 Log 的 ethereumTxFailed（execution reverted）。
const crypto = require("crypto");

const cosmosTxHash = (b64) => crypto.createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").toUpperCase();
const base = (explorer) => `${explorer.replace(/\/$/, "")}/zh_TW`;
const explorerTxUrl = (explorer, hash) => `${base(explorer)}/transactions/${hash}?netType=hub`;
const explorerBlockUrl = (explorer, height) => `${base(explorer)}/blocks/${height}?netType=hub`;

/**
 * 由 EVM 交易編號找外層交易編號。回傳 null＝還沒上鏈；{ height, hash: null }＝找到區塊但對不上哪一筆。
 * 區塊只有一筆交易時直接採用；多筆時查每筆的 ethereum_tx 事件比對 ethereumTxHash。
 */
async function findCosmosTx({ provider, restUrl, fetchImpl = fetch, timeoutMs = 8000 }, evmHash) {
  const receipt = await provider.getTransactionReceipt(evmHash);
  if (!receipt) return null;
  const rest = restUrl.replace(/\/$/, "");
  const get = async (p) => {
    const r = await fetchImpl(rest + p, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`ME Hub ${r.status}`);
    return r.json();
  };
  const height = receipt.blockNumber;
  const block = await get(`/cosmos/base/tendermint/v1beta1/blocks/${height}`);
  const hashes = (block?.block?.data?.txs || []).map(cosmosTxHash);
  if (hashes.length === 1) return { height, hash: hashes[0] };
  const want = evmHash.toLowerCase();
  for (const h of hashes) {
    const tx = await get(`/cosmos/tx/v1beta1/txs/${h}`).catch(() => null);
    const attrs = (tx?.tx_response?.events || []).filter((e) => e.type === "ethereum_tx").flatMap((e) => e.attributes || []);
    if (attrs.some((a) => a.key === "ethereumTxHash" && String(a.value).toLowerCase() === want)) return { height, hash: h };
  }
  return { height, hash: null };
}

module.exports = { cosmosTxHash, explorerTxUrl, explorerBlockUrl, findCosmosTx };
