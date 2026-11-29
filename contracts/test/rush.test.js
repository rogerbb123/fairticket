const { expect } = require('chai');
const { ethers } = require('hardhat');
const { up, down, summarize, summarizeFlood, simulate, queryEvents, waitReceipt } = require('../lib/rush');
const { validateNetwork } = require('../lib/attack-live');

describe('C-2／W2c 搶票報告', function () {
  const wallets = ['0xAa', '0xBb', '0xCc', '0xDd'];
  const log = (i, batch = 0) => ({ args: { wallet: wallets[i], batch, zone: 0, qty: 1, firstTokenId: 12 + i }, transactionHash: `交易${i}`, blockNumber: 10 + i, blockAt: 2 + i });
  it('類別依地址不分大小寫，未知錢包標為真人，失敗與退款分開', function () {
    const people = [{ id: 'bot-0', kind: 'bot', wallet: '0xaa', pressAt: 0.05, key: '不可公開' },
      { id: 'sim-0', kind: 'sim', wallet: wallets[1], pressAt: 1 },
      { id: 'late-0', kind: 'late', wallet: wallets[2], error: '太晚' }];
    const result = summarize(people, [log(0), log(1), log(3, 1)], [log(1)], [log(0), log(3, 1)]);
    expect(result.participants.map(p => p.status)).to.deep.equal(['refunded', 'filled', 'failed', 'refunded']);
    expect(result.participants[3]).to.include({ kind: 'real', pressAt: null, batch: 2 });
    expect(result.participants[1].firstTokenId).to.equal(13);
    expect(result.batches).to.deep.equal([{ batch: 1, orders: 2, filled: 1 }, { batch: 2, orders: 1, filled: 0 }]);
    expect(JSON.stringify(result)).not.to.include('不可公開');
    expect(result.participants[2].batch).to.equal(null);
  });
  it('W8b 塞車摘要只公開統計，含拒絕、未送及跨區塊收據', function () {
    const result = summarizeFlood({ count: 5, key: '不可公開', txs: [
      { sent: true, block: 10, blockAt: 2 }, { sent: true, block: 10, blockAt: 2 },
      { sent: true, block: 12, blockAt: 4 }, { attempted: true, error: '節點拒絕' }, {}] });
    expect(result).to.deep.equal({ count: 5, sent: 3, included: 3, firstBlockAt: 2, lastBlockAt: 4, blocks: 2 });
    expect(summarizeFlood({ count: 1, txs: [] })).to.deep.equal({ count: 1, sent: 0, included: 0, firstBlockAt: null, lastBlockAt: null, blocks: 0 });
  });
  it('W8b 未啟用與舊狀態沒有塞車欄位皆為空值', function () {
    expect(summarizeFlood({ count: 0, txs: [] })).to.equal(null);
    expect(summarizeFlood(null)).to.equal(null);
    expect(summarizeFlood({}.flood)).to.equal(null);
  });
  it('尚未結算不能假裝成退款', function () {
    expect(() => summarize([], [log(0)], [], [])).to.throw('尚未完成結算');
  });
  it('中選率只按第 1 批各類別人數計算；無人類別為零', function () {
    const people = wallets.map((wallet, i) => ({ wallet, kind: ['bot', 'sim', 'sim', 'late'][i] }));
    const ordered = [log(0), log(1), log(2), log(3, 1)];
    expect(simulate(people, ordered, 3, 1, 20).winRate).to.deep.equal({ bot: 1, sim: 1, late: 0, real: 0 });
    let seed = 0;
    const r = simulate(people, ordered, 1, 1, 2000, () => ethers.id(String(seed++)));
    expect(r.winRate.bot + r.winRate.sim * 2).to.be.closeTo(1, 0.00001);
    expect(r.winRate.bot).to.be.closeTo(1 / 3, 0.04);
    expect(simulate([], [], 10, 1, 20).winRate).to.deep.equal({ bot: 0, sim: 0, late: 0, real: 0 });
  });
  it('送款進位、回收捨去且不產生負金額', function () {
    expect(up(10000000001n)).to.equal(20000000000n);
    expect(up(10000000000n)).to.equal(10000000000n);
    expect(down(19999999999n)).to.equal(10000000000n);
    expect(down(-1n)).to.equal(0n);
    expect(down(1n)).to.equal(0n);
  });
  it('待確認交易以收據輪詢，不依賴未實作的等待 API', async function () {
    let calls = 0;
    const receipt = { status: 1 };
    expect(await waitReceipt({ getTransactionReceipt: async () => ++calls > 1 ? receipt : null }, '交易', 100, 1)).to.equal(receipt);
    await expect(waitReceipt({ getTransactionReceipt: async () => null }, '交易', 2, 1)).to.be.rejectedWith('仍待確認');
  });
  it('事件查詢每段不超過一萬塊且包含首尾', async function () {
    const calls = [];
    const ft = { filters: Object.fromEntries(['Ordered', 'OrderFilled', 'OrderRefunded'].map(n => [n, () => n])),
      queryFilter: async (name, start, end) => { calls.push([name, start, end]); return []; } };
    await queryEvents(ft, 1, 7, 20007);
    expect(calls.length).to.equal(9);
    expect(calls.slice(0, 3).map(c => c.slice(1))).to.deep.equal([[7, 10006], [10007, 20006], [20007, 20007]]);
  });
  it('拒絕真身分測試網、錯誤鏈及其他本機網路名稱', function () {
    expect(() => validateNetwork('metestnet', 400)).to.throw();
    expect(() => validateNetwork('metestnetdemo', 31337)).to.throw();
    expect(() => validateNetwork('hardhat', 31337)).to.throw();
    expect(() => validateNetwork('localhost', 31337)).not.to.throw();
    expect(() => validateNetwork('metestnetdemo', 400)).not.to.throw();
  });
});

// 真實時間整合測試使用程序內的 Hardhat 鏈，避免依賴外部服務或設定檔。
describe('C-2／W2c 真實時間整合', function () {
  for (const count of [0, 20]) it(`完成下單、結算、公開報告、回收，再接續不重複送交易（塞車 ${count} 筆）`, async function () {
    this.timeout(120000);
    const fs = require('fs'), path = require('path');
    const hre = require('hardhat');
    const { deployFairTicket } = require('../lib/deploy');
    const { main } = require('../scripts/rush-testnet');
    await hre.network.provider.send('hardhat_reset');
    const [source] = await ethers.getSigners();
    const signer = new ethers.Wallet(ethers.id('fairticket-rush:local-pass'));
    const { ft, core } = await deployFairTicket(hre, source.address, signer.address, source);
    const receipt = await core.deploymentTransaction().wait();
    const root = fs.mkdtempSync(path.join(path.resolve(__dirname, '../..'), '.rush-test-'));
    fs.mkdirSync(path.join(root, 'deployments'));
    fs.writeFileSync(path.join(root, 'deployments/localhost.json'), JSON.stringify({ chainId: 31337, address: await ft.getAddress(), deploymentId: receipt.blockHash, deployBlock: receipt.blockNumber }));
    const out = path.join(root, 'report.json');
    const env = { PASS_SIGNER_KEY: signer.privateKey, SECRET_SALT: ethers.id('fairticket-rush:local-salt'),
      RUSH_FLOOD: String(count), RUSH_LEAD_SECS: '20', RUSH_SIM: '3', RUSH_LATE: '1', RUSH_SUPPLY: '2', RUSH_OUT: out, PASS_URL: 'http://127.0.0.1:1' };
    // 與 localhost 相同的鏈與網路參數，僅傳輸改成程序內 provider。
    const runtime = { ...hre, network: { name: 'localhost', config: { chainId: 31337 } } };
    try {
      const sourceNonce = await ethers.provider.getTransactionCount(source.address);
      const interrupted = new Proxy(source, { get(target, property) {
        if (property === 'sendTransaction') return async req => {
          const tx = await target.sendTransaction(req);
          await tx.wait();
          throw Error('模擬廣播後、保存交易編號前中斷');
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const interruptedRuntime = { ...runtime, ethers: { ...ethers, getSigners: async () => [interrupted] } };
      await expect(main({ runtime: interruptedRuntime, root, env })).to.be.rejectedWith('模擬廣播後');
      expect(await ethers.provider.getTransactionCount(source.address)).to.equal(sourceNonce + 1);
      await main({ runtime, root, env: { ...env, RUSH_RESUME: '1' } });
      const result = JSON.parse(fs.readFileSync(out));

      expect(result.source).to.equal('local-sim');
      expect(result.participants).to.have.length(5);
      expect(result.participants.filter(p => p.status === 'filled')).to.have.length(2);
      expect(result.sampleTicket).not.to.equal(null);
      expect(result.simulation.runs).to.equal(2000);
      expect(result.participants.every(p => p.block !== null)).to.equal(true);
      expect(result.participants.filter(p => p.batch === 1)).to.have.length(4);
      expect(JSON.stringify(result)).not.to.match(/privateKey|nullifier|did:me|raw|salt/);
      const file = path.join(root, 'deployments/rush-state.localhost.json');
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).to.equal(0o600); // Windows 沒有 Unix 檔案權限，讀出來一律 666
      const state = JSON.parse(fs.readFileSync(file));
      if (count) {
        expect(result.flood).to.include({ count, sent: count, included: count });
        expect(state.flood.txs.every(tx => tx.attempted && tx.blockAt >= 0)).to.equal(true);
        expect(state.actions['fund:flood']).to.exist;
        expect(state.actions['sweep:flood']).to.exist;
        expect(await ethers.provider.getBalance(state.flood.wallet)).to.be.lessThan(ethers.parseEther('0.001'));
        const txs = state.flood.txs.map(tx => ethers.Transaction.from(tx.raw));
        for (const [i, tx] of txs.entries()) {
          expect(tx).to.include({ type: 0, gasLimit: 21000n, value: 0n, to: state.flood.wallet, nonce: txs[0].nonce + i });
        }
        expect(JSON.stringify(result)).not.to.include(state.flood.key);
      } else {
        expect(result.flood).to.equal(null);
        delete state.flood;
        fs.writeFileSync(file, JSON.stringify(state));
      }
      expect(state.actions['fund:bot-0'].nonce).to.equal(sourceNonce);
      for (const p of state.people) {
        expect(await ft.credits(p.wallet)).to.equal(0n);
        expect(await ethers.provider.getBalance(p.wallet)).to.be.lessThan(ethers.parseEther('0.01'));
      }
      expect(await ft.ownerOf(result.sampleTicket.tokenId)).to.equal(result.sampleTicket.holder);
      const nonce = await ethers.provider.getTransactionCount(source.address);
      await main({ runtime, root, env: { ...env, RUSH_RESUME: '1', RUSH_REFUND_ONLY: '1', RUSH_FLOOD: '無效但接續不讀取' } });
      expect(await ethers.provider.getTransactionCount(source.address)).to.equal(nonce);
      expect(fs.existsSync(`${file}.lock`)).to.equal(false);

    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      await hre.network.provider.send('evm_setIntervalMining', [0]);
    }
  });
});
