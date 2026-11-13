// ID-4／DM-3：完全注入假的 RPC 與 REST，不使用環境金鑰。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkTestnet } = require('../../scripts/check-testnet');
const { checkReal, queryLogs } = require('../../scripts/check-real');
const A = '0x'+'11'.repeat(20), B = '0x'+'22'.repeat(20), N = '0x'+'ab'.repeat(32);
const deployment = {address:A, sales:A, relay:A, passSigner:B, deploymentId:'測試', deployBlock:2, chainId:400};
const provider = {getNetwork:async()=>({chainId:400n}), getBlock:async()=>({number:12}), getBlockNumber:async()=>20003, getCode:async()=>'0x1234'};
const response = body => ({ok:true, json:async()=>body});
test('健康檢查成功且缺 artifact 只是提示', async()=> {
  const output=[];
  assert.equal(await checkTestnet({deployment, provider, contract:{passSigner:async()=>B}, fetchImpl:async()=>response({}), log:s=>output.push(s)}),0);
  assert.ok(output.some(s=>s.includes('先編譯')));
});
test('舊部署、錯誤 chainId、程式大小、簽章與服務配置皆失敗且不洩漏例外',async()=>{
  const output=[];
  const bad={...deployment}; delete bad.relay;
  const failures=await checkTestnet({deployment:bad,provider:{...provider,getNetwork:async()=>({chainId:1n})},contract:{passSigner:async()=>A},artifact:{deployedBytecode:'0x12'},env:{PASS_URL:'http://測試',AI_URL:'http://測試'},fetchImpl:async()=>{throw Error('不可輸出的機密');},log:s=>output.push(s)});
  assert.ok(failures>=7); assert.ok(!output.join('').includes('不可輸出的機密'));
});
test('健康檢查分辨真實與模擬模式以及 deploymentId',async()=>{
  const fetchImpl=async url=>response(url.endsWith('/v1/config')?{deploymentId:'錯誤'}:url.includes('1317')?{}:{chainId:400,contract:A,identityMode:'mock',platformLow:true,chainSync:{}});
  assert.equal(await checkTestnet({deployment,provider,contract:{passSigner:async()=>B},env:{PASS_URL:'http://測試',AI_URL:'http://測試'},fetchImpl,log:()=>{}}),2);
});
test('事件查詢從部署區塊起且每段不超過 10000',async()=>{
  const ranges=[];
  await queryLogs({queryFilter:async(_,a,b)=>{ranges.push([a,b]);return[];}},'過濾',2,20003);
  assert.deepEqual(ranges,[[2,10001],[10002,20001],[20002,20003]]);
});
function fixture(events={}) {
  const names=['Registered','Ordered','QueueJoined','TicketClaimed','OrderFilled','TicketMatched','TicketTransferred'];
  return {filters:Object.fromEntries(names.map(n=>[n,()=>n])),queryFilter:async(n,from)=>from===2?(events[n]||[]):[],tickets:async()=>({inPool:false,refunded:false}),ownerOf:async()=>A,getEventInfo:async()=>[{maxPerPerson:1}]};
}
test('真身分驗證只顯示匿名前 8 碼，不輸出 DID',async()=>{
  const output=[];
  const contract=fixture({Registered:[{args:{wallet:A,nullifier:N}}],TicketClaimed:[{args:{wallet:A,nullifier:N,tokenId:1n}}]});
  const fetchImpl=async()=>({ok:true,text:async()=>JSON.stringify({info:{did:'不可輸出的身分',status:'DID_STATUS_ACTIVE',kycLevel:'KYC_LEVEL_TWO'}})});
  assert.equal(await checkReal({eventId:1,addresses:[A],deployment,provider,contract,fetchImpl,log:s=>output.push(s)}),0);
  assert.ok(output.join('').includes(N.slice(0,8))); assert.ok(!output.join('').includes(N)); assert.ok(!output.join('').includes('不可輸出的身分'));
});
test('跨錢包重複、未達標購票、同人登記與超額購票均會失敗',async()=>{
  const contract=fixture({Registered:[A,B].map(wallet=>({args:{wallet,nullifier:N}})),OrderFilled:[{args:{wallet:A,nullifier:N,firstTokenId:1n,qty:2n}}]});
  assert.equal(await checkReal({eventId:1,addresses:[A,B],same:[[A,B]],deployment,provider,contract,identity:{lookup:async()=>({hasMeId:false,kycVerified:false})},log:()=>{}}),5);
});
test('身分服務連線失敗不會被當作沒有身分',async()=>{
  const output=[];
  assert.equal(await checkReal({eventId:1,addresses:[A],deployment,provider,contract:fixture(),identity:{lookup:async()=>{throw Error('不可輸出的身分');}},log:s=>output.push(s)}),1);
  assert.ok(!output.join('').includes('不可輸出的身分'));
});
