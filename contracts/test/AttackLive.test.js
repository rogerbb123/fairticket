// DM-3：離線驗證，不連共享測試網。
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compress, scale, validateNetwork, limits, saveState, receiptComplete, parallel } = require('../lib/attack-live');
describe('真實時間重播的邊界', function () {
  it('線性壓縮且不超出時間窗', function () {
    expect(compress(50, 100, 300)).equal(150);
    expect(compress(200, 100, 300)).equal(300);
    expect(compress(-1, 100, 300)).equal(0);
    expect(() => compress(1, 0, 300)).to.throw();
  });
  it('以整數比例縮小金額', function () {
    expect(scale('11000000000000000', 1000000000000000n, 10000000000000000n)).equal(1100000000000000n);
    expect(() => scale(1, 1, 0)).to.throw();
  });
  it('拒絕真實模式、錯誤鏈及過大情境', function () {
    expect(() => validateNetwork('metestnet', 400)).to.throw();
    expect(() => validateNetwork('metestnetdemo', 31337)).to.throw();
    validateNetwork('metestnetdemo', 400); validateNetwork('localhost', 31337);
    expect(() => limits(400, { funders: [], actors: Array.from({length:61}, () => ({fundings:[]})) })).to.throw();
    expect(() => limits(400, { funders: Array(251).fill({}), actors: [] })).to.throw();
  });
  it('只有成功的鏈上收據算完成', function () {
    expect(receiptComplete(null)).equal(false);
    expect(receiptComplete({status:0})).equal(false);
    expect(receiptComplete({status:1})).equal(true);
  });
  it('原子保存且權限為 600', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-state-'));
    try { const file = path.join(dir, 'state.json'); saveState(file, {actions:{a:{done:true}}}); if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).equal(0o600); /* Windows 沒有 Unix 檔案權限，讀出來一律 666 */ expect(JSON.parse(fs.readFileSync(file)).actions.a.done).equal(true); }
    finally { fs.rmSync(dir, {recursive:true, force:true}); }
  });
  it('並行數受限且失敗時等待正在執行的工作結束', async function () {
    let current = 0, max = 0, done = 0;
    await parallel([1,2,3,4,5], 2, async () => { current++; max = Math.max(max,current); await new Promise(r=>setTimeout(r,5)); current--; done++; });
    expect(max).equal(2); expect(done).equal(5);
  });
});

describe('交易中斷接續', function () {
  const { keccak256 } = require('ethers');
  const { recoverReceipt } = require('../lib/attack-live');
  const address = '0x'+'11'.repeat(20), to = '0x'+'22'.repeat(20);
  const action = () => ({nonce:3,block:10,to,value:'5',dataHash:keccak256('0x')});
  const tx = {from:address,to,nonce:3,value:5n,data:'0x',hash:'交易代號'};
  const provider = {getBlockNumber:async()=>10,getBlock:async()=>({transactions:['交易代號']}),getTransaction:async()=>tx,getTransactionReceipt:async()=>({status:1}),getTransactionCount:async()=>3};
  it('廣播後尚未保存 hash，仍由鏈上 sender/nonce 找回收據', async function () {
    const a=action(); expect((await recoverReceipt(provider,a,address)).status).equal(1); expect(a.hash).equal(tx.hash);
  });
  it('僅本機 done 旗標不足以跳過鏈上驗證', async function () {
    const a={...action(),done:true};
    expect(await recoverReceipt({...provider,getBlock:async()=>({transactions:[]})},a,address)).equal(null);
  });
  it('同 nonce 的不同交易不能誤認為已完成', async function () {
    let rejected=false;
    try { await recoverReceipt({...provider,getTransaction:async()=>({...tx,value:6n})},action(),address); } catch { rejected=true; }
    expect(rejected).equal(true);
  });
  it('未確認交易不得再次注資', async function () {
    let rejected=false;
    try { await recoverReceipt({...provider,getBlock:async()=>({transactions:[]}),getTransactionCount:async()=>4},action(),address); } catch { rejected=true; }
    expect(rejected).equal(true);
  });
});
