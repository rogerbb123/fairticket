// 通行證與匿名代號格式（規格書 11.5、12.2）。必須與 contracts/lib/signing.js 及合約一致，
// test/server.test.js 會交叉比對。這裡保留獨立副本，讓服務可以單獨部署。
const { solidityPackedKeccak256, getBytes, isHexString } = require("ethers");

/** SECRET_SALT 可以是 32 bytes 的 hex，或任意字串（取 keccak256） */
function saltToBytes32(salt) {
  if (isHexString(salt, 32)) return salt;
  return solidityPackedKeccak256(["string"], [salt]);
}

/** nullifier = keccak256(SECRET_SALT, did, eventId)：同人同場固定、不同場不同，無法反推 ME ID */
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

async function signPass(signer, fields) {
  return signer.signMessage(getBytes(passHash(fields)));
}

async function signAccessPass(signer, fields) {
  return signer.signMessage(getBytes(accessPassHash(fields)));
}

/**
 * 申請通行證時，粉絲用錢包簽這段文字證明「是本人申請」（一次有效一段時間，不必每張都簽）。
 * 沒有這個的話，任何人都能拿別人的地址一直申請，把對方的限流次數用完（搶票時讓對手拿不到通行證）。
 * 格式必須與 web/src/lib/signing.js 的 passAuthMessage 相同（signing-web.test.js 交叉比對）。
 */
const PASS_AUTH_MAX_SEC = 3600;
const passAuthMessage = (address, until, deploymentId, contract) =>
  `FairTicket 申請購票通行證 v2\n部署：${deploymentId}\n合約：${contract.toLowerCase()}\n錢包：${address.toLowerCase()}\n有效到：${until}\n（只用來證明是本人申請，不會花費任何款項）`;

module.exports = { saltToBytes32, computeNullifier, passHash, signPass, accessPassHash, signAccessPass, passAuthMessage, PASS_AUTH_MAX_SEC };
