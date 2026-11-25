const test = require("node:test");
const assert = require("node:assert/strict");
const { validateIdentityMode, validateIdentityTarget } = require("../src/identity-policy");

const demo = "0xecd7ed4e6f56944EB6f39bD86d9528C726616a16";
const real = "0x9f4bF153E44e8f8dc6726874B6469549038c08AA";

test("Real and unexpected network names cannot select mock identity", () => {
  for (const network of ["metestnet", "production", "metestnetdemo-typo"]) {
    assert.throws(() => validateIdentityMode(network, "mock"), /Mock/);
  }
  assert.doesNotThrow(() => validateIdentityMode("metestnet", "mehub"));
  assert.throws(() => validateIdentityMode("metestnet", "typo"), /IDENTITY_MODE/);
});

test("mock works on the local chain and the approved Demo deployment", () => {
  for (const [network, chainId, contractAddress] of [["localhost", 31337, real], ["metestnetdemo", 400, demo]]) {
    assert.doesNotThrow(() => validateIdentityMode(network, "mock"));
    assert.doesNotThrow(() => validateIdentityTarget({ network, identityMode: "mock", contractAddress }, chainId));
  }
});

test("mock fails closed on chain mismatch, RPC failure or a contract override", () => {
  for (const [network, chainId, contractAddress] of [
    ["localhost", 400, demo], ["localhost", null, demo],
    ["metestnetdemo", 31337, demo], ["metestnetdemo", null, demo],
    ["metestnetdemo", 400, undefined], ["metestnetdemo", 400, real],
    ["metestnetdemo", 400, "0xC9A5B0F5dC22563629eCA11E931F0f82ee72673A"],
  ]) {
    assert.throws(() => validateIdentityTarget({ network, identityMode: "mock", contractAddress }, chainId), /拒絕啟動/);
  }
  assert.doesNotThrow(() => validateIdentityTarget({ network: "metestnet", identityMode: "mehub", contractAddress: real }, 400));
});
