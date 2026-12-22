// ME 區塊瀏覽器的連結格式（2026-11-24 實測 https://www.explorer-testnet.me；2026-12-22 更新：官方改版後語言代碼是 zh-TW，舊的 zh_TW 會 404）：
//   交易：/zh-TW/transactions/<外層編號>?netType=hub。EVM 交易在 ME Hub 上被包成 MsgEthereumTx，瀏覽器只認外層（Cosmos）編號，
//         不能用 0x 交易編號查；外層編號由身分驗證服務 /v1/explorer/tx/<0x 編號> 查出後轉址（pass-service/src/explorer.js）。
//   錢包：/zh-TW/accountDetails/<me1…>（用 0x 也打得開，但餘額會顯示 0）
//   合約：/zh-TW/accountDetails/<0x…>?isContractAddress=true
//   區塊：/zh-TW/blocks/<高度>?netType=hub

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

/** 0x 位址 → me1… 位址（同一組 20 bytes；與 pass-service/src/bech32.js 的 hexToMe 相同） */
export function hexToMe(hex, hrp = "me") {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) throw new Error("不是 0x 位址");
  const bytes = hex.slice(2).match(/../g).map((b) => parseInt(b, 16));
  let acc = 0, bits = 0;
  const data = [];
  for (const v of bytes) {
    acc = (acc << 8) | v;
    bits += 8;
    while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...chk].map((d) => CHARSET[d]).join("");
}

const base = (explorer) => `${String(explorer).replace(/\/$/, "")}/zh-TW`;

/** 交易連結：經身分驗證服務查外層編號後轉址；本機鏈（沒有瀏覽器）回傳 null */
export const explorerTxUrl = (explorer, passUrl, hash) => (explorer && hash ? `${passUrl}/v1/explorer/tx/${hash}` : null);
/** 錢包或合約的連結 */
export function explorerAddressUrl(explorer, address, { contract = false } = {}) {
  if (!explorer || !address) return null;
  if (contract) return `${base(explorer)}/accountDetails/${address}?isContractAddress=true`;
  try {
    return `${base(explorer)}/accountDetails/${hexToMe(address)}`;
  } catch {
    return `${base(explorer)}/accountDetails/${address}`;
  }
}
export const explorerBlockUrl = (explorer, height) => (explorer ? `${base(explorer)}/blocks/${height}?netType=hub` : null);
