// 入場碼（規格書 11.5、CK-1）與抽選重算（11.4、LT-8）
import { getBytes, solidityPackedKeccak256, verifyMessage } from "ethers";

/** 申請通行證的本人證明（與 pass-service/src/signing.js 相同） */
export const PASS_AUTH_TTL = 30 * 60;
export const passAuthMessage = (address, until, deploymentId, contract) =>
  `FairTicket 申請購票通行證 v2\n部署：${deploymentId}\n合約：${contract.toLowerCase()}\n錢包：${address.toLowerCase()}\n有效到：${until}\n（只用來證明是本人申請，不會花費任何款項）`;

export const CHECKIN_WINDOW = 30;
export const windowOf = (unix) => Math.floor(unix / CHECKIN_WINDOW);

export function checkInHash({ tokenId, window, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "uint256", "uint256", "uint256", "address"],
    ["FT_CHECKIN", tokenId, window, chainId, contract]
  );
}

export const MAX_ENTRY_KEY_TTL = 15 * 60; // 與合約相同：到驗票口才授權

/** 入場金鑰授權（合約 entryKeyHash）：持票人授權手機上的臨時金鑰代簽入場碼 */
export function entryKeyHash({ tokenId, entryKey, validUntil, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "uint256", "address", "uint64", "uint256", "address"],
    ["FT_ENTRYKEY", tokenId, entryKey, validUntil, chainId, contract]
  );
}

/**
 * QR code 內容
 *   FT1.<chainId>.<tokenId>.<window>.<持票人簽章>                                  → 合約 checkIn
 *   FT2.<chainId>.<tokenId>.<window>.<入場金鑰>.<授權期限>.<持票人授權>.<金鑰簽章>  → 合約 checkInDelegated
 */
export function encodeEntryCode({ chainId, tokenId, window, sig, entryKey, validUntil, auth }) {
  if (entryKey) return `FT2.${chainId}.${tokenId}.${window}.${entryKey}.${validUntil}.${auth}.${sig}`;
  return `FT1.${chainId}.${tokenId}.${window}.${sig}`;
}

const isSig = (s) => /^0x[0-9a-fA-F]{130}$/.test(s);
const isUint = (s) => /^\d+$/.test(s);

export function decodeEntryCode(text) {
  const parts = String(text).trim().split(".");
  if (parts[0] === "FT1" && parts.length === 5) {
    const [, chainId, tokenId, window, sig] = parts;
    if (!isUint(chainId) || !isUint(tokenId) || !isUint(window) || !isSig(sig)) return null;
    return { v: 1, chainId: Number(chainId), tokenId: BigInt(tokenId), window: Number(window), sig };
  }
  if (parts[0] === "FT2" && parts.length === 8) {
    const [, chainId, tokenId, window, entryKey, validUntil, auth, sig] = parts;
    if (!isUint(chainId) || !isUint(tokenId) || !isUint(window) || !/^0x[0-9a-fA-F]{40}$/.test(entryKey) || !isUint(validUntil) || !isSig(auth) || !isSig(sig)) return null;
    return { v: 2, chainId: Number(chainId), tokenId: BigInt(tokenId), window: Number(window), entryKey, validUntil: Number(validUntil), auth, sig };
  }
  return null;
}

/** 用錢包直接簽（FT1）。示範帳號與匯入私鑰不會跳視窗，用這個。 */
export async function signEntryCode(signer, { tokenId, window, chainId, contract }) {
  const sig = await signer.signMessage(getBytes(checkInHash({ tokenId, window, chainId, contract })));
  return encodeEntryCode({ chainId, tokenId, window, sig });
}

/** 持票人錢包簽一次授權（MetaMask 只跳這一次） */
export async function signEntryKeyAuth(signer, { tokenId, entryKey, validUntil, chainId, contract }) {
  return signer.signMessage(getBytes(entryKeyHash({ tokenId, entryKey, validUntil, chainId, contract })));
}

/** 用手機上的入場金鑰代簽（FT2），不會跳視窗 */
export async function signEntryCodeWithKey(keyWallet, { tokenId, window, chainId, contract, validUntil, auth }) {
  const sig = await keyWallet.signMessage(getBytes(checkInHash({ tokenId, window, chainId, contract })));
  return encodeEntryCode({ chainId, tokenId, window, sig, entryKey: keyWallet.address, validUntil, auth });
}

export function recoverEntrySigner({ tokenId, window, sig, chainId, contract }) {
  return verifyMessage(getBytes(checkInHash({ tokenId, window, chainId, contract })), sig);
}

/**
 * 驗票端本機驗證（CK-2）：回傳代表的持票人地址，規則與合約 checkIn／checkInDelegated 一致（鏈上仍會再檢查一次）。
 */
export function recoverEntryHolder(code, { chainId, contract, now }) {
  const signer = recoverEntrySigner({ tokenId: code.tokenId, window: code.window, sig: code.sig, chainId, contract });
  if (code.v === 1) return { holder: signer };
  if (signer.toLowerCase() !== code.entryKey.toLowerCase()) return { holder: null, why: "入場金鑰簽章不符" };
  if (now > code.validUntil) return { holder: null, why: "手機授權已過期，請持票人重新開啟入場碼" };
  if (code.validUntil > now + MAX_ENTRY_KEY_TTL) return { holder: null, why: "手機授權期限不合法" };
  const holder = verifyMessage(getBytes(entryKeyHash({ tokenId: code.tokenId, entryKey: code.entryKey, validUntil: code.validUntil, chainId, contract })), code.auth);
  return { holder };
}

export const computeRandomness = (seed, blockHash) => solidityPackedKeccak256(["bytes32", "bytes32"], [seed, blockHash]);

export function shuffle(items, randomness) {
  const q = items.slice();
  const n = BigInt(q.length);
  for (let i = 0n; i < n; i++) {
    const h = BigInt(solidityPackedKeccak256(["bytes32", "uint256"], [randomness, i]));
    const j = i + (h % (n - i));
    if (j !== i) [q[Number(i)], q[Number(j)]] = [q[Number(j)], q[Number(i)]];
  }
  return q;
}

export const NONE = 255;

/** 依志願配位（與合約 _allocate、contracts/lib/lottery.js 相同） */
export function allocate(order, supplies) {
  const used = supplies.map(() => 0);
  return order.map(({ pref1, pref2 }) => {
    if (used[pref1] < supplies[pref1]) return used[pref1]++, pref1;
    if (pref2 !== NONE && used[pref2] < supplies[pref2]) return used[pref2]++, pref2;
    return NONE;
  });
}

// ── 分批搶購的結算重算：必須與合約 FairTicketSales.settleBatch、contracts/lib/batch.js 相同 ──

/** 本批亂數 = keccak256(錨定區塊雜湊, 活動編號, 批次) */
export function batchRandomness(blockHash, eventId, batch) {
  return solidityPackedKeccak256(["bytes32", "uint256", "uint32"], [blockHash, eventId, batch]);
}

/** 同一批的訂單洗牌：位置 i 與 i + keccak(r, i) % (n - i) 交換；只有一筆時不洗牌 */
export function shuffleBatch(items, randomness) {
  const a = [...items];
  const n = a.length;
  if (n <= 1) return a;
  for (let i = 0; i < n; i++) {
    const j = i + Number(BigInt(solidityPackedKeccak256(["bytes32", "uint256"], [randomness, i])) % BigInt(n - i));
    if (j !== i) [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
