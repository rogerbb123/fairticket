// 通行證、匿名代號、入場碼的雜湊與簽章格式（規格書第 11.5、12.2 節）。
// pass-service、web、測試都必須與這裡的格式一致。
const { solidityPackedKeccak256, getBytes } = require("ethers");

const CHECKIN_WINDOW = 30;

/** nullifier = keccak256(SECRET_SALT, did, eventId) */
function computeNullifier(saltBytes32, did, eventId) {
  return solidityPackedKeccak256(["bytes32", "string", "uint256"], [saltBytes32, did, eventId]);
}

function passHash({ wallet, nullifier, eventId, expiry, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "address", "bytes32", "uint256", "uint64", "uint256", "address"],
    ["FT_PASS", wallet, nullifier, eventId, expiry, chainId, contract]
  );
}

/** 無障礙資格通行證（合約 _verifyAccessPass）：與通行證相同欄位，前綴 FT_ACCESS */
function accessPassHash({ wallet, nullifier, eventId, expiry, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "address", "bytes32", "uint256", "uint64", "uint256", "address"],
    ["FT_ACCESS", wallet, nullifier, eventId, expiry, chainId, contract]
  );
}

function checkInHash({ tokenId, window, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "uint256", "uint256", "uint256", "address"],
    ["FT_CHECKIN", tokenId, window, chainId, contract]
  );
}

/** 入場金鑰授權：持票人授權 entryKey 在 validUntil 前代簽入場碼（合約 checkInDelegated） */
function entryKeyHash({ tokenId, entryKey, validUntil, chainId, contract }) {
  return solidityPackedKeccak256(
    ["string", "uint256", "address", "uint64", "uint256", "address"],
    ["FT_ENTRYKEY", tokenId, entryKey, validUntil, chainId, contract]
  );
}

/** EIP-191 個人簽章 */
async function signPass(signer, fields) {
  return signer.signMessage(getBytes(passHash(fields)));
}

async function signAccessPass(signer, fields) {
  return signer.signMessage(getBytes(accessPassHash(fields)));
}

async function signCheckIn(signer, fields) {
  return signer.signMessage(getBytes(checkInHash(fields)));
}

async function signEntryKeyAuth(signer, fields) {
  return signer.signMessage(getBytes(entryKeyHash(fields)));
}

const windowOf = (unixSeconds) => Math.floor(unixSeconds / CHECKIN_WINDOW);

const MAX_ENTRY_KEY_TTL = 15 * 60; // 與合約 MAX_ENTRY_KEY_TTL 相同：到驗票口才授權

module.exports = { CHECKIN_WINDOW, MAX_ENTRY_KEY_TTL, computeNullifier, passHash, checkInHash, entryKeyHash, signPass, signCheckIn, signEntryKeyAuth, windowOf, accessPassHash, signAccessPass };
