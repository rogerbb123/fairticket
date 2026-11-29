// C-2／W2c：以真實時間廣播，不使用快轉；狀態檔含機密，不可公開。
const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { attachFairTicket } = require('../lib/deploy');
const { computeNullifier, signPass } = require('../lib/signing');
const { validateNetwork, saveState, recoverReceipt } = require('../lib/attack-live');
const { up, down, report, writeReport, waitReceipt } = require('../lib/rush');
const ROOT = path.resolve(__dirname, '../..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let stage = '檢查設定';

async function main({ runtime = hre, root = ROOT, env = process.env } = {}) {
  const { ethers, network } = runtime, provider = ethers.provider;
  validateNetwork(network.name, network.config.chainId);
  const { chainId } = await provider.getNetwork();
  validateNetwork(network.name, chainId);
  const dep = JSON.parse(fs.readFileSync(path.join(root, `deployments/${network.name}.json`)));
  if (String(dep.chainId) !== String(chainId) || !dep.deploymentId) throw Error('部署紀錄不符');
  const [source] = await ethers.getSigners(), sourceAddress = await source.getAddress();
  const ft = await attachFairTicket(runtime, dep.address, source);
  const refundOnly = env.RUSH_REFUND_ONLY === '1';
  const passSigner = refundOnly ? null : new ethers.Wallet(env.PASS_SIGNER_KEY);
  if (!refundOnly && (!ethers.isHexString(env.SECRET_SALT, 32) || (await ft.passSigner()).toLowerCase() !== passSigner.address.toLowerCase())) throw Error('通行證設定不符');
  const file = path.join(root, `deployments/rush-state.${network.name}.json`), lock = `${file}.lock`;
  if (env.RUSH_RESUME && env.RUSH_RESUME !== '1' && path.resolve(env.RUSH_RESUME) !== file) throw Error('接續檔案必須是本網路的預設狀態檔');
  for (const f of [file, `${file}.tmp`, lock]) if (fs.existsSync(f) && fs.lstatSync(f).isSymbolicLink()) throw Error('狀態或鎖檔不可為符號連結');
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('鎖檔無效');
    try { process.kill(pid, 0); throw Error('仍有程序執行中'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
    fs.unlinkSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  }
  let localMining = false;
  try {
    let state;
    if (fs.existsSync(file)) {
      if (!env.RUSH_RESUME && !refundOnly) throw Error('已有狀態檔，請接續或封存後再建立');
      state = JSON.parse(fs.readFileSync(file)); fs.chmodSync(file, 0o600);
      if (state.network !== network.name || state.contract !== dep.address || state.deploymentId !== dep.deploymentId || state.source !== sourceAddress) throw Error('狀態與部署或資金來源不符');
    } else {
      if (env.RUSH_RESUME || refundOnly) throw Error('沒有可接續的狀態');
      const integer = (name, fallback, min, max) => {
        const n = Number(env[name] ?? fallback);
        if (!Number.isSafeInteger(n) || n < min || n > max) throw Error(`${name} 超出範圍`);
        return n;
      };
      const sim = integer('RUSH_SIM', 20, 0, 100), late = integer('RUSH_LATE', 4, 0, 100);
      const price = ethers.parseEther(env.RUSH_PRICE_MEC || '0.001');
      if (price <= 0n || price !== up(price)) throw Error('票價必須是正數且為 10^10 wei 的整數倍');
      const people = [['bot', 1], ['sim', sim], ['late', late]].flatMap(([kind, count]) => Array.from({ length: count }, (_, i) => {
        const w = ethers.Wallet.createRandom();
        return { id: `${kind}-${i}`, kind, wallet: w.address, key: w.privateKey, delay: kind === 'bot' ? 0.05 : kind === 'sim' ? 0.3 + Math.random() * 7.7 : 16 + Math.random() * 8 };
      }));
      const count = integer('RUSH_FLOOD', 0, 0, 500);
      const floodWallet = count ? ethers.Wallet.createRandom() : null;
      state = { flood: count ? { count, wallet: floodWallet.address, key: floodWallet.privateKey, txs: [] } : null, network: network.name, contract: dep.address, deploymentId: dep.deploymentId, source: sourceAddress,
        run: ethers.hexlify(ethers.randomBytes(16)), price: String(price), supply: integer('RUSH_SUPPLY', 10, 1, 10000),
        batchSecs: integer('RUSH_BATCH_SECS', 15, 1, 3600), lead: integer('RUSH_LEAD_SECS', 600, 5, 86400), people, actions: {} };
    }
    state.flood ??= null;
    const save = () => saveState(file, state); save();
    // 本機鏈每秒自然出塊，僅設定挖礦間隔，從不指定區塊時間。
    // 關掉「每筆交易立刻出塊」：否則同一秒內很多筆交易會各自出塊、每塊時間至少加 1 秒，鏈上時間跑得比真實時間快
    if (network.name === 'localhost') { await provider.send('evm_setAutomine', [false]); await provider.send('evm_setIntervalMining', [1000]); localMining = true; }
    const latest = () => provider.getBlock('latest');
    async function nextBlock(previous) {
      const started = Date.now();
      while (true) {
        const block = await latest();
        if (block.number > previous) return block;
        if (Date.now() - started > 120000) throw Error('等待新區塊逾時');
        await sleep(100);
      }
    }
    const wallet = p => new ethers.Wallet(p.key, provider);
    // 先記意圖再廣播；即使收據寫入前中斷，也按發送者與流水號恢復。
    async function transaction(id, signer, populate) {
      let action = state.actions[id];
      const address = await signer.getAddress();
      if (action) {
        if (action.hash) await waitReceipt(provider, action.hash);
        const receipt = await recoverReceipt(provider, action, address);
        if (receipt) { if (!receipt.status) throw Error('已記錄的交易失敗'); return receipt; }
      }
      const req = await populate();
      if (BigInt(req.value || 0) !== down(req.value || 0)) throw Error('交易金額未取整');
      req.gasLimit ||= (await signer.estimateGas(req)) * 3n / 2n;
      if (!action) {
        action = state.actions[id] = { address, nonce: await provider.getTransactionCount(address, 'pending'), block: await provider.getBlockNumber(),
          to: req.to, value: String(req.value || 0), dataHash: ethers.keccak256(req.data || '0x') };
        save();
      }
      if (action.to.toLowerCase() !== req.to.toLowerCase() || action.value !== String(req.value || 0) || action.dataHash !== ethers.keccak256(req.data || '0x')) throw Error('接續交易意圖改變');
      const tx = await signer.sendTransaction({ ...req, nonce: action.nonce });
      action.hash = tx.hash; save();
      const receipt = await tx.wait(); action.done = true; save(); return receipt;
    }
    const call = (id, signer, method, args) => transaction(id, signer, () => ft.connect(signer)[method].populateTransaction(...args));
    const fee = (await provider.getFeeData()).gasPrice;
    if (!fee) throw Error('無法取得手續費');
    const reserve = up(fee * 1200000n * 3n / 2n), price = BigInt(state.price);
    if (!refundOnly && !state.eventId) {
      stage = '注資與建立活動';
      let remaining = state.people.length;
      for (const p of state.people) {
        const action = state.actions[`fund:${p.id}`];
        if (!action) continue;
        if (action.hash) await waitReceipt(provider, action.hash);
        const receipt = await recoverReceipt(provider, action, sourceAddress);
        if (receipt?.status) remaining--;
      }
      save();
      // 塞車交易出 10 倍手續費（模擬願意出價插隊的人；ME 測試網單價極低，成本仍可忽略）
      const floodValue = state.flood ? up(fee * 10n * 21000n * BigInt(state.flood.count) + fee * 21000n * 3n) : 0n;
      const floodAction = state.actions['fund:flood'];
      const floodFunded = floodAction && (await recoverReceipt(provider, floodAction, sourceAddress))?.status;
      const required = (price + reserve + fee * 21000n) * BigInt(remaining) + fee * 3000000n + (state.flood && !floodFunded ? floodValue + fee * 21000n : 0n);
      console.log(`預估需 ${ethers.formatEther(required)} MEC（手續費已留五成餘裕）`);
      if (await provider.getBalance(sourceAddress) < required) throw Error('來源餘額不足');
      for (const p of state.people) await transaction(`fund:${p.id}`, source, async () => ({ to: p.wallet, value: up(price + reserve) }));
      if (state.flood) await transaction('fund:flood', source, async () => ({ to: state.flood.wallet, value: floodAction ? BigInt(floodAction.value) : floodValue }));
      if (!state.params) {
        state.saleStart = (await latest()).timestamp + state.lead;
        state.params = { mode: 1, maxPerPerson: 1, royaltyBps: 500, transferLimit: 1, onePerHolder: false, batchSecs: state.batchSecs,
          regStart: state.saleStart, regEnd: state.saleStart + Math.max(30, state.batchSecs * 2), startTime: state.saleStart + 7 * 86400, revealDeadline: 0 };
        save();
      }
      const rc = await call('create', source, 'createEvent', [state.params, [{ price, supply: state.supply, accessible: false }], ethers.ZeroHash]);
      state.eventId = Number(rc.logs.map(l => { try { return ft.interface.parseLog(l); } catch { return null; } }).find(l => l?.name === 'EventCreated').args.eventId); save();
      await putMeta(source, state, env).catch(() => console.log('警告：活動資訊未寫入身分驗證服務'));
    }
    if (!refundOnly && !state.ordersFinished) {
      stage = '校時與預簽下單';
      const observed = await nextBlock((await latest()).number);
      state.clockOffset = observed.timestamp - Date.now() / 1000; save();
      console.log(`活動 #${state.eventId}：${state.supply} 張、每批 ${state.batchSecs} 秒；鏈上時差 ${state.clockOffset.toFixed(3)} 秒`);
      console.log(`${env.WEB_URL || 'http://localhost:5173'}/e/${state.eventId}`);
      for (const p of state.people) {
        if (p.raw || p.attempted) continue;
        const w = wallet(p), nullifier = computeNullifier(env.SECRET_SALT, `did:me:rush-testnet:${state.run}:${p.id}`, state.eventId), expiry = state.saleStart + 300;
        const sig = await signPass(passSigner, { wallet: p.wallet, nullifier, eventId: state.eventId, expiry, chainId, contract: dep.address });
        const req = await ft.connect(w).order.populateTransaction(state.eventId, 0, 1, nullifier, expiry, sig, { value: price });
        // 開賣前無法 estimateGas：採既有模擬的 400000 上限再加五成。
        p.raw = await w.signTransaction({ ...req, chainId, nonce: await provider.getTransactionCount(p.wallet), gasLimit: 600000n, gasPrice: fee * 3n / 2n + 1n, type: 0 });
        p.txHash = ethers.keccak256(p.raw); save();
      }
      if (state.flood && !state.flood.txs.length) {
        const w = wallet(state.flood), txs = [];
        const nonce = await provider.getTransactionCount(w.address);
        for (let i = 0; i < state.flood.count; i++) {
          const raw = await w.signTransaction({ to: w.address, value: 0n, chainId, nonce: nonce + i,
            type: 0, gasLimit: 21000n, gasPrice: fee * 10n });
          txs.push({ raw, hash: ethers.keccak256(raw) });
        }
        state.flood.txs = txs; save();
      }
      stage = '依真實時間下單';
      const floodBroadcast = (async () => {
        const pending = (state.flood?.txs || []).filter(tx => !tx.attempted);
        if (!pending.length) return;
        const target = (state.saleStart - state.clockOffset) * 1000;
        if (target < Date.now()) {
          for (const tx of pending) { tx.attempted = true; tx.skipped = true; tx.error = '接續時已錯過原定送出時間，未補送'; }
          save(); return;
        }
        while (Date.now() < target) await sleep(Math.min(1000, target - Date.now()));
        // 先一次保存所有嘗試紀錄，再同時廣播，避免逐筆寫檔拖慢下單。
        for (const tx of pending) tx.attempted = true;
        save();
        await Promise.allSettled(pending.map(async tx => {
          try { await provider.broadcastTransaction(tx.raw); tx.sent = true; }
          catch (e) { tx.error = ['string', 'number'].includes(typeof e.code) ? e.code : '節點拒絕'; }
        }));
        save();
      })();
      await Promise.all(state.people.map(async p => {
        if (p.attempted) return;
        const target = (state.saleStart + p.delay - state.clockOffset) * 1000;
        if (target < Date.now()) { p.attempted = true; p.error = '接續時已錯過原定下單時間，未補送'; p.txHash = null; save(); return; }
        while (Date.now() < target) await sleep(Math.min(1000, target - Date.now()));
        p.pressAt = Date.now() / 1000 + state.clockOffset - state.saleStart;
        p.attempted = true; save();
        try { await provider.broadcastTransaction(p.raw); }
        catch (e) { p.error = `廣播未確認（${typeof e.code === 'string' ? e.code : '節點拒絕'}），將查核鏈上收據`; }
        save();
      }));
      await floodBroadcast;
    }
    // 回收模式也先確認已廣播交易，避免回收與尚未入塊的下單爭用流水號。
    if (!state.ordersFinished || refundOnly) {
      // 已嘗試的下單絕不重送；未知收據不能誤當失敗後回收相同流水號。
      for (const p of state.people.filter(p => p.txHash && p.attempted)) {
        let rc = await provider.getTransactionReceipt(p.txHash);
        const tx = await provider.getTransaction(p.txHash);
        if (!rc && tx) rc = await waitReceipt(provider, p.txHash);
        if (!rc && tx) throw Error('下單仍待確認，請稍後接續');
        if (rc) { p.block = rc.blockNumber; p.blockAt = (await provider.getBlock(rc.blockNumber)).timestamp - state.saleStart; p.error = rc.status ? null : '交易已上鏈但被合約拒絕'; }
        else p.error = p.error || '沒有上鏈紀錄，未重送';
        save();
      }
      state.ordersFinished = true; save();
    }
    // 塞車收據共用等待上限；未入塊只記錄錯誤，不中止訂單結算。
    await Promise.all((state.flood?.txs || []).filter(tx => tx.attempted && !tx.block && !tx.skipped).map(async tx => {
      try {
        const rc = await waitReceipt(provider, tx.hash);
        tx.block = rc.blockNumber;
        tx.blockAt = (await provider.getBlock(rc.blockNumber)).timestamp - state.saleStart;
      } catch (e) { tx.error = ['string', 'number'].includes(typeof e.code) ? e.code : '沒有上鏈紀錄'; }
    }));
    save();
    if (state.eventId) {
      stage = '等待結束並結算';
      let block = await latest(), failures = 0;
      while (true) {
        const s = await ft.settlement(state.eventId), length = await ft.ordersLength(state.eventId);
        if (block.timestamp >= state.params.regEnd && s.cursor >= length) break;
        if (s.cursor < length) {
          try { await (await ft.settleBatch(state.eventId, 50, { gasLimit: 6000000n })).wait(); failures = 0; }
          catch { if (++failures >= 120) throw Error('結算持續失敗，請接續'); }
        }
        block = await nextBlock(block.number);
      }
      state.result = await report({ ft, provider, dep, people: state.people, flood: state.flood, source: network.name === 'localhost' ? 'local-sim' : 'testnet', network: network.name, chainId,
        eventId: state.eventId, saleStart: state.saleStart, batchSecs: state.batchSecs, supply: state.supply, priceMec: ethers.formatEther(price) });
      save();
    }
    stage = '提領與回收';
    for (const p of [...state.people, ...(state.flood ? [{ ...state.flood, id: 'flood' }] : [])]) {
      const w = wallet(p);
      if (p.id === 'flood' && await provider.getTransactionCount(p.wallet, 'pending') > await provider.getTransactionCount(p.wallet)) {
        console.log('塞車錢包仍有待確認交易，暫緩回收；請稍後以 RUSH_REFUND_ONLY=1 接續');
        continue;
      }
      if (await ft.credits(p.wallet) > 0n) {
        if (await provider.getBalance(p.wallet) < reserve) await transaction(`topup:${p.id}`, source, async () => ({ to: p.wallet, value: reserve }));
        await call(`withdraw:${p.id}`, w, 'withdraw', []);
      }
      if (state.actions[`sweep:${p.id}`]) {
        const a = state.actions[`sweep:${p.id}`];
        await transaction(`sweep:${p.id}`, w, async () => ({ to: sourceAddress, value: BigInt(a.value), gasLimit: 21000n }));
        continue;
      }
      const gasPrice = (await provider.getFeeData()).gasPrice;
      const keep = state.result?.sampleTicket?.holder === p.wallet ? ethers.parseEther('0.001') : 0n;
      const value = down(await provider.getBalance(p.wallet) - gasPrice * 21000n * 3n / 2n - keep);
      if (value > 0n) await transaction(`sweep:${p.id}`, w, async () => ({ to: sourceAddress, value, gasLimit: 21000n, gasPrice }));
    }
    state.complete = true; save();
    if (state.result) {
      const out = env.RUSH_OUT || path.join(root, `web/src/data/rush-${network.name}.json`);
      writeReport(out, state.result);
      console.log('\n══════ 本次結果 ══════');
      for (const kind of ['bot', 'sim', 'late', 'real']) {
        const rows = state.result.participants.filter(p => p.kind === kind);
        console.log(`  ${{ bot: '搶票腳本', sim: '模擬真人', late: '晚到者', real: '網頁隊員' }[kind]}：${rows.filter(p => p.status === 'filled').length}/${rows.length} 人拿到票；第 1 批模擬中選率 ${(100 * state.result.simulation.winRate[kind]).toFixed(1)}%`);
      }
      if (state.result.flood) {
        const f = state.result.flood;
        const first = state.result.participants.filter(p => p.batch === 1 && p.pressAt != null && p.blockAt != null);
        const latency = first.length ? (first.reduce((sum, p) => sum + p.blockAt - p.pressAt, 0) / first.length).toFixed(3) : '無資料';
        console.log(`  塞車：送出 ${f.sent}／上鏈 ${f.included} 筆；首末上鏈間隔 ${f.included ? f.lastBlockAt - f.firstBlockAt : '無資料'} 秒；分布 ${f.blocks} 個區塊；第 1 批訂單平均上鏈延遲 ${latency} 秒`);
      }
      for (const p of state.result.participants) if (p.txHash) console.log(`${p.id}：${{ filled: '中選', refunded: '退款', failed: '失敗' }[p.status]} ${chainId === 400n ? 'https://www.explorer-testnet.me/tx/' : '本機交易：'}${p.txHash}`);
      console.log(`已輸出 ${out}；保留示範票 ${state.result.sampleTicket?.tokenId ?? '無（本次沒有模擬真人中選）'}`);
    }
  } finally {
    try { if (localMining) { await provider.send('evm_setIntervalMining', [0]); await provider.send('evm_setAutomine', [true]); } }
    finally { fs.unlinkSync(lock); }
  }
}

async function putMeta(organizer, state, env) {
  const { ethers } = hre;
  const meta = { title: `搶票實測 #${state.eventId}`, description: 'C-2：搶票腳本、模擬真人與隊員以真實時間同場搶票。', venue: '線上', organizer_name: 'FairTicket 示範', poster_url: '', notice: '', zones: [{ name: '全區', color: '#ff5a1f' }] };
  const ts = Math.floor(Date.now() / 1000);
  const msg = `FairTicket 活動資訊\n活動:${state.eventId}\n時間:${ts}\n內容:${ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(meta)))}`;
  const sig = await organizer.signMessage(msg);
  const res = await fetch(`${env.PASS_URL || 'http://localhost:8787'}/v1/events/${state.eventId}`, { method: 'PUT', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', 'x-ft-address': await organizer.getAddress(), 'x-ft-timestamp': String(ts), 'x-ft-signature': sig }, body: JSON.stringify({ meta }) });
  if (!res.ok) throw Error('活動資訊寫入失敗');
}
module.exports = { main };
if (require.main === module) main().catch((e) => {
  // 只印錯誤代碼或節點訊息的前段（與 attack-live.js 相同），不印交易內容
  const why = typeof e?.code === 'string' ? `（${e.code}）` : typeof e?.code === 'number' ? `（節點錯誤 ${e.code}：${String(e.message).slice(0, 160)}）` : e?.message && !e.code ? `（${String(e.message).slice(0, 160)}）` : '';
  console.error(`搶票實測失敗：${stage}${why}。請檢查設定；使用 RUSH_RESUME=1 接續，或 RUSH_REFUND_ONLY=1 回收。`);
  process.exitCode = 1;
});
