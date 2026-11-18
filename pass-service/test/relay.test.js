// C-3：三處代付格式與 kind 1～8 一致，取回沿用既有簽章型別。
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { pathToFileURL } = require('url');
const path = require('path');
const lib = require('../../contracts/lib/relay');
const svc = require('../src/relay');
test('C3-h 合約工具、前端與服務對 kind 1～8 的簽章互通', async () => {
  const web = await import(pathToFileURL(path.join(__dirname, '../../web/src/lib/relay.js')).href);
  assert.deepEqual(web.ACTION_TYPES, lib.ACTION_TYPES);
  assert.deepEqual(svc.ACTION_TYPES, lib.ACTION_TYPES);
  assert.deepEqual(web.KIND, lib.KIND);
  assert.deepEqual(Object.values(lib.KIND), [1, 2, 3, 4, 5, 6, 7, 8]);
  const wallet = Wallet.createRandom();
  const domain = { chainId: 31337, contract: Wallet.createRandom().address };
  for (const kind of Object.values(lib.KIND)) {
    const action = lib.makeAction(kind, { a: 42, b: 3, nonce: 0, deadline: 1800000000 });
    const parsed = svc.parseAction(web.actionJson(action));
    assert.deepEqual(parsed, action);
    const sig = await web.signAction(wallet, domain, action);
    assert.equal(await lib.signAction(wallet, domain, action), sig);
    assert.equal(svc.recoverSigner(parsed, sig, domain), wallet.address);
  }
  for (const kind of [0, 9, -1, 1.5]) {
    assert.equal(svc.parseAction(web.actionJson(lib.makeAction(kind, { nonce: 0, deadline: 1800000000 }))), null);
  }
});
