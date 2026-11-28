// ID-4／DM-3：只讀測試網健康檢查；所有失敗均隱藏原始例外。
const fs = require('fs');
const path = require('path');
const { Contract, FetchRequest, JsonRpcProvider, Wallet, formatEther, parseEther } = require('ethers');
// ME 測試網的 HTTPS 閘道會擋沒有 User-Agent 的請求（403），ethers 在 Node 預設不帶（2026-11-28 實測）
const rpcReq = (url) => { const r = new FetchRequest(url); r.setHeader("user-agent", "FairTicket"); return r; };
const { hexToMe } = require('../pass-service/src/bech32');
const ROOT = path.resolve(__dirname, '..');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
async function json(fetchImpl, url) {
  const r = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw Error('服務無回應');
  return r.json();
}
async function checkTestnet({ network = 'metestnet', deployment: d, provider, fetchImpl = fetch, env = {}, artifact, contract, log = console.log }) {
  let failures = 0;
  async function check(label, fn) {
    try { if (!(await fn())) throw Error(); log(`✓ ${label}`); }
    catch { failures++; log(`✗ ${label}`); }
  }
  await check('部署紀錄完整（✗ 表示是舊版部署，需要重新部署）', async () =>
    d && ['address', 'sales', 'relay', 'deploymentId', 'deployBlock', 'passSigner'].every(k => d[k] !== undefined && d[k] !== null && d[k] !== ''));
  await check('RPC 與 chainId', async () => {
    const n = await provider.getNetwork(); const block = await provider.getBlock('latest');
    log(`最新區塊：${block.number}`); return String(n.chainId) === String(d.chainId);
  });
  for (const key of ['address', 'sales', 'relay']) await check(`${key} 鏈上程式碼`, async () => {
    const code = await provider.getCode(d[key]); return code && code !== '0x';
  });
  if (artifact) await check('鏈上合約是目前這版（✗ 表示鏈上是別的版本）', async () => (await provider.getCode(d.address)).length === artifact.deployedBytecode.length);
  else log('提示：請先編譯合約以比對執行碼大小');
  const ft = contract || (d?.address ? new Contract(d.address, ['function passSigner() view returns (address)'], provider) : null);
  await check('鏈上 passSigner 與部署紀錄一致', async () => equal(await ft.passSigner(), d.passSigner));
  if (env.PASS_SIGNER_KEY) await check('.env 的簽章金鑰屬於這份合約', async () => equal(await ft.passSigner(), new Wallet(env.PASS_SIGNER_KEY).address));
  for (const key of ['DEPLOYER_KEY', 'KEEPER_KEY']) if (env[key]) await check(`${key} 餘額查詢`, async () => {
    const address = new Wallet(env[key]).address; const balance = await provider.getBalance(address);
    log(`${address} ${hexToMe(address)}：${formatEther(balance)} MEC`);
    if (balance < parseEther('0.1')) log('警告：餘額低於 0.1 MEC'); return true;
  });
  await check('ME Hub REST', async () => { await json(fetchImpl, `${env.ME_HUB_REST_URL || 'https://beta-hub-1317.explorer-testnet.me'}/cosmos/base/tendermint/v1beta1/node_info`); return true; });
  if (env.PASS_URL) {
    await check('身分服務設定與資金', async () => {
      const h = await json(fetchImpl, `${env.PASS_URL}/v1/health`);
      return String(h.chainId) === String(d.chainId) && equal(h.contract, d.address) && h.identityMode === (network === 'metestnet' ? 'mehub' : 'mock') && h.platformLow !== true;
    });
    await check('服務部署代號', async () => (await json(fetchImpl, `${env.PASS_URL}/v1/config`)).deploymentId === d.deploymentId);
  }
  if (env.AI_URL) await check('AI 鏈上同步', async () => !!(await json(fetchImpl, `${env.AI_URL}/v1/health`)).chainSync);
  return failures;
}
function loadEnvironment(network) {
  if (process.env.FT_SKIP_DOTENV === '1') return;
  const dotenv = require('../pass-service/node_modules/dotenv');
  if (network) dotenv.config({ path: path.join(ROOT, `.env.${network}`), quiet: true }); // 該模式自己的設定優先
  dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
}
if (require.main === module) (async () => {
  const network = process.argv[2] || 'metestnet';
  if (!['metestnet', 'metestnetdemo'].includes(network)) throw Error();
  loadEnvironment(network);
  let deployment, artifact;
  try { deployment = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', `${network}.json`))); } catch { /* 交由檢查回報 */ }
  try { artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/artifacts/contracts/FairTicket.sol/FairTicket.json'))); } catch { /* 編譯提示 */ }
  const provider = new JsonRpcProvider(rpcReq(process.env.ME_EVM_RPC_URL || 'https://beta-hub-8545.explorer-testnet.me'));
  try { process.exitCode = (await checkTestnet({ network, deployment, artifact, provider, env: process.env })) ? 1 : 0; }
  finally { provider.destroy(); }
})().catch(() => { console.error('✗ 健康檢查設定階段失敗'); process.exitCode = 1; });
module.exports = { checkTestnet, json, equal, loadEnvironment, ROOT };
