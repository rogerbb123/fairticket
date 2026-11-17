// AI-1～AI-3／DM-3：以鏈上時間重播；僅限體驗模式。不得使用快轉 RPC。
const fs = require('fs');
const path = require('path');
const hre = require('hardhat');
const { attachFairTicket } = require('../lib/deploy');
const { generateScenario, makeAttackPass, request, riskClient, reportRisk } = require('../lib/attack-common');
const { compress, scale, validateNetwork, limits, saveState, receiptComplete, parallel, recoverReceipt } = require('../lib/attack-live');
const ROOT = path.resolve(__dirname, '../..');
const pause = () => new Promise(resolve => setTimeout(resolve, 2000));
let stage = '啟動檢查';
async function main() {
  const { ethers, network } = hre, provider = ethers.provider, env = process.env;
  validateNetwork(network.name, network.config.chainId);
  const { chainId } = await provider.getNetwork(); validateNetwork(network.name, chainId);
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, `deployments/${network.name}.json`)));
  if (!dep.relay || String(dep.chainId) !== String(chainId)) throw Error();
  const source = (await ethers.getSigners())[0]; const sourceAddress = await source.getAddress();
  const ft = await attachFairTicket(hre, dep.address, source);
  const passSigner = new ethers.Wallet(env.PASS_SIGNER_KEY);
  if (!env.SECRET_SALT || (await ft.passSigner()).toLowerCase() !== passSigner.address.toLowerCase()) throw Error();
  const passUrl = env.PASS_URL || 'http://localhost:8787', ai = env.AI_URL || 'http://localhost:8100';
  const health = await request(passUrl, '/v1/health', 'GET');
  if (health.identityMode !== 'mock' || health.contract?.toLowerCase() !== dep.address.toLowerCase()) throw Error();
  // 資金來源錢包要被 AI 當成交易所，否則規模小時（注資不到 50 人）所有人會經由它連成同一個群組。
  if (chainId === 400n && !(await request(ai, '/v1/health', 'GET')).knownExchanges?.includes(sourceAddress.toLowerCase())) {
    console.error(`請在 AI 服務設定 KNOWN_EXCHANGE_WALLETS 包含 ${sourceAddress} 後重新啟動`); throw Error();
  }
  const dir = path.join(ROOT, '.attack'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 排他鎖避免兩個程序同時操作相同錢包；異常終止後須確認舊 PID 已不存在。
  const lock = path.join(dir, `${network.name}.lock`);
  try { const fd = fs.openSync(lock, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); }
  catch {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    try { process.kill(pid, 0); throw Error('仍在執行'); } catch (e) { if (e.code !== 'ESRCH') throw Error(); }
    fs.unlinkSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  }
  try {
    let file = env.ATTACK_RESUME ? path.resolve(env.ATTACK_RESUME) : null, state;
    if (!file) {
      const unfinished = fs.readdirSync(dir).filter(n => n.startsWith(`${network.name}-`) && n.endsWith('.json')).filter(n => !JSON.parse(fs.readFileSync(path.join(dir, n))).complete);
      if (unfinished.length > 1) throw Error('請指定接續檔案');
      if (unfinished.length) { file = path.join(dir, unfinished[0]); console.log('發現未完成的測試，將依鏈上紀錄接續'); }
    }
    if (file) {
      if (path.dirname(file) !== dir || fs.lstatSync(file).isSymbolicLink()) throw Error();
      state = JSON.parse(fs.readFileSync(file)); fs.chmodSync(file, 0o600);
      if (state.network !== network.name || state.contract !== dep.address || state.deploymentId !== dep.deploymentId || state.source !== sourceAddress) throw Error();
    } else {
      if (env.ATTACK_REFUND_ONLY === '1') throw Error('沒有回收狀態');
      const scenario = generateScenario({ profile: env.ATTACK_PROFILE || 'baseline', mode: env.ATTACK_MODE || 'lottery', seed: env.ATTACK_SEED || '42', ring: env.ATTACK_RING || 12, normal: env.ATTACK_NORMAL || 24 });
      const window = Number(env.ATTACK_WINDOW_SEC || 300), after = Number(env.ATTACK_AFTER_SEC || 180);
      if (![window, after].every(n => Number.isSafeInteger(n) && n > 0)) throw Error();
      const price = ethers.parseEther(env.ATTACK_PRICE_MEC || '0.01'); if (price <= 0n) throw Error();
      state = { network: network.name, contract: dep.address, deploymentId: dep.deploymentId, source: sourceAddress, seed: ethers.hexlify(ethers.randomBytes(32)), drawSeed: ethers.hexlify(ethers.randomBytes(32)), scenario, price: String(price), window, after, actions: {}, tokens: {}, eventId: null, initialBalance: String(await provider.getBalance(sourceAddress)) };
      file = path.join(dir, `${network.name}-pending.json`);
      if (fs.existsSync(file)) throw Error();
    }
    const sc = state.scenario, actors = sc.actors, price = BigInt(state.price);
    const concurrency = Number(env.ATTACK_CONCURRENCY || 8);
    await parallel([], concurrency, async () => {});
    const transactionCount = limits(chainId, sc);
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.maxFeePerGas || feeData.gasPrice;
    if (!gasPrice || gasPrice <= 0n) throw Error();
    // ME 測試網的轉帳金額必須是 10^10 wei（鏈上最小單位 0.00000001 MEC）的整數倍，否則節點直接拒絕；本機鏈沒有這個限制，但一律照做
    const UNIT = 10n ** 10n, up = v => (v + UNIT - 1n) / UNIT * UNIT, down = v => v / UNIT * UNIT;
    const reserve = up(gasPrice * 1200000n);
    // AI 的「剛好票價」容許範圍是絕對金額（0.002），票價要維持在模型校準的 0.01 附近；
    // 為了省測試幣，只把「遠超過票價」的部分壓成百分之一（對判斷沒有影響：都不是剛好票價）。
    const band = price * 2n;
    const scaled = v => { const x = scale(v, price, sc.event.priceWei); return up(x <= band ? x : band + (x - band) / 100n); };
    const wallet = id => new ethers.Wallet(ethers.id(`${state.seed}:${id}`), provider);
    const allIds = [...new Set([...sc.funders.map(f => f.id), ...actors.map(a => a.id), ...actors.filter(a => a.transfer).map(a => `buyer:${a.id}`), 'collector'])];
    // 即使後續讀鏈上狀態會跳過領票等操作，仍先補齊所有收據與費用。
    for (const [actionId, action] of Object.entries(state.actions)) {
      if (state.skipped?.[actionId]) continue;
      const receipt = await recoverReceipt(provider, action, action.address);
      if (receipt) {
        action.done = receiptComplete(receipt); action.fee = String(receipt.fee); saveState(file, state);

      }
    }
    const funders = Object.fromEntries(sc.funders.map(f => [f.id, f]));
    const budgets = {};
    function budget(id, visited = new Set()) {
      if (visited.has(id)) throw Error(); visited.add(id);
      const children = sc.funders.filter(f => f.fundedBy === id);
      const outgoing = actors.flatMap(a => a.fundings).filter(f => f.funder === id);
      const need = children.reduce((n, c) => n + budget(c.id, new Set(visited)), 0n) + outgoing.reduce((n, f) => n + scaled(f.wei), 0n) + (gasPrice * 21000n + UNIT) * BigInt(children.length + outgoing.length + 2);
      return budgets[id] = need > scaled(funders[id].balanceWei) ? need : scaled(funders[id].balanceWei);
    }
    sc.funders.filter(f => !f.fundedBy).forEach(f => budget(f.id));
    const funds = sc.funders.filter(f => !f.fundedBy).reduce((n, f) => n + budgets[f.id], 0n) + actors.flatMap(a => a.fundings).filter(f => f.funder === '__exchange__').reduce((n, f) => n + scaled(f.wei), 0n) + reserve * BigInt(actors.length + actors.filter(a => a.transfer).length + 1);
    const estimated = funds + gasPrice * BigInt(transactionCount) * 400000n;
    const balance = await provider.getBalance(sourceAddress);
    // 接續時已轉出的資金仍在測試錢包中，只預留尚未完成交易與補款所需的上限。
    const remaining = Math.max(0, transactionCount - Object.values(state.actions).filter(a => a.done).length);
    let required = (state.eventId ? gasPrice * BigInt(remaining) * 400000n : estimated) * 3n / 2n;
    if (env.ATTACK_REFUND_ONLY === '1') {
      required = 0n;
      for (const id of allIds) if (await ft.credits(wallet(id).address) > 0n && await provider.getBalance(wallet(id).address) < reserve / 4n) required += reserve / 4n + gasPrice * 21000n;
      required = required * 3n / 2n;
    }
    console.log(`預估交易上限 ${transactionCount}；需要 ${ethers.formatEther(required)} MEC，現在 ${ethers.formatEther(balance)} MEC`);
    if (balance < required) throw Error();
    const save = () => saveState(file, state); save();
    const latest = () => provider.getBlock('latest');
    async function waitFor(predicate) {
      let ticks = 0;
      while (!await predicate(await latest())) { if (++ticks % 25 === 0) console.log(`等待鏈上區塊：${stage}`); await pause(); }
    }
    // 先保存 nonce 與起始區塊；即使在廣播與寫入 hash 之間中斷，也能按 sender/nonce 找回交易。
    async function transaction(id, signer, populate) {
      let action = state.actions[id];
      const address = await signer.getAddress();
      if (action) {
        const receipt = await recoverReceipt(provider, action, address);
        if (receipt && receiptComplete(receipt)) { action.done = true; action.fee = String(receipt.fee); save(); return receipt; }
        if (receipt) {
          // 上鏈後被合約拒絕的交易沒有改變任何狀態（例如估手續費之後換了批次而手續費不足）：換新的流水號重送，最多兩次
          if ((action.retries || 0) >= 2) throw Error('交易失敗');
          state.failedFees = String(BigInt(state.failedFees || 0) + BigInt(receipt.fee));
          action = state.actions[id] = { address, nonce: await provider.getTransactionCount(address, 'pending'), block: await provider.getBlockNumber(), retries: (action.retries || 0) + 1 }; save();
        } else if (await provider.getTransactionCount(address, 'pending') > action.nonce) throw Error('交易尚未確認');
      } else {
        action = state.actions[id] = { address, nonce: await provider.getTransactionCount(address, 'pending'), block: await provider.getBlockNumber() }; save();
      }
      const populated = await populate();
      // 估算值加五成：合約呼叫的實際用量會隨上鏈當下的狀態變動（分批搶購換批時多寫一格儲存）
      if (populated.data && populated.gasLimit == null) populated.gasLimit = (await signer.estimateGas(populated)) * 3n / 2n;
      action.to = populated.to; action.value = String(populated.value || 0n);
      action.dataHash = ethers.keccak256(populated.data || '0x'); save();
      const tx = await signer.sendTransaction({ ...populated, nonce: action.nonce });
      action.hash = tx.hash; save();
      if (chainId === 400n && env.ATTACK_VERBOSE === '1') console.log(`https://www.explorer-testnet.me/tx/${tx.hash}`);
      let receipt;
      try { receipt = await tx.wait(); } catch (error) { receipt = error.receipt; if (!receipt) throw Error(); }
      action.done = receiptComplete(receipt); action.fee = String(receipt.fee); save();
      if (!action.done) return transaction(id, signer, populate);
      return receipt;
    }
    const call = (id, signer, method, args) => transaction(id, signer, () => ft.connect(signer)[method].populateTransaction(...args));
    const transfer = (id, from, to, value) => transaction(id, from, async () => ({ to, value: up(value) }));
    const parsed = (rc, name) => rc.logs.map(l => { try { return ft.interface.parseLog(l); } catch { return null; } }).filter(l => l?.name === name);
    const logs = async name => {
      const result = [], end = await provider.getBlockNumber();
      for (let b = state.deployBlock; b <= end; b += 10000) result.push(...await ft.queryFilter(ft.filters[name](state.eventId), b, Math.min(end, b + 9999)));
      return result;
    };
    const makePass = async (id) => makeAttackPass({ signer: passSigner, salt: env.SECRET_SALT, wallet: wallet(id).address, id, eventId: state.eventId, ts: (await latest()).timestamp, chainId, contract: dep.address });
    async function refreshTokens() {
      for (const name of ['TicketClaimed', 'OrderFilled', 'TicketMatched']) for (const l of await logs(name)) {
        const a = actors.find(a => wallet(a.id).address.toLowerCase() === (l.args.wallet || l.args.buyer).toLowerCase());
        if (a) {
          state.tokens[a.id] = String(l.args.tokenId ?? l.args.firstTokenId);
          state.acquiredAt ||= {};
          state.acquiredAt[a.id] = (await provider.getBlock(l.blockNumber)).timestamp;
        }
      }
      save();
    }
    if (env.ATTACK_REFUND_ONLY !== '1') {
      stage = '依序注資';
      const funding = sc.funders.map(f => ({ at: f.createdAtSec, id: `fund:${f.id}`, from: f.fundedBy ? wallet(f.fundedBy) : source, to: wallet(f.id).address, value: budgets[f.id], parent: f.fundedBy }));
      actors.forEach(a => a.fundings.forEach((f, i) => funding.push({ at: f.atSec, id: `fund:${a.id}:${i}`, from: f.funder === '__exchange__' ? source : wallet(f.funder), to: wallet(a.id).address, value: scaled(f.wei), parent: f.funder === '__exchange__' ? null : f.funder })));
      // AI 會把「一小時內從交易所收到幾乎相同的剛好票價」的錢包連在一起。離線情境裡單人粉絲和集團相隔好幾天入金，
      // 照真實時間跑時全部擠在幾分鐘內，所以單人粉絲先入金；ATTACK_FUNDING_GAP_SEC ≥ 3600 時等這段時間再繼續，否則報告分開列。
      const gap = Number(env.ATTACK_FUNDING_GAP_SEC || 0); if (!Number.isSafeInteger(gap) || gap < 0) throw Error();
      const soloIds = new Set(actors.filter(a => a.role === 'solo').map(a => a.id));
      for (const f of funding.filter(f => soloIds.has(f.id.split(':')[1]))) await transfer(f.id, f.from, f.to, f.value);
      state.soloFundedAt ||= (await latest()).timestamp; save();
      if (gap) { stage = '等待入金間隔'; await waitFor(b => b.timestamp >= state.soloFundedAt + gap); stage = '依序注資'; }
      const queue = funding.filter(f => !soloIds.has(f.id.split(':')[1])).sort((a, b) => a.at - b.at), funded = new Set();
      while (queue.length) {
        const index = queue.findIndex(f => !f.parent || funded.has(f.parent)); if (index < 0) throw Error();
        const f = queue.splice(index, 1)[0]; await transfer(f.id, f.from, f.to, f.value);
        if (f.id.startsWith('fund:F-')) funded.add(f.id.slice(5));
      }
      for (const a of actors) await transfer(`gas:${a.id}`, source, wallet(a.id).address, reserve);
      stage = '建立活動';
      if (!state.eventId) {
        if (!state.params) {
          const now = (await latest()).timestamp, regStart = now + 30;
          state.params = { mode: sc.event.mode === 'batch' ? 1 : 0, maxPerPerson: 1, royaltyBps: sc.event.royaltyBps, transferLimit: 1, onePerHolder: false, batchSecs: 15, regStart, regEnd: regStart + state.window + Math.ceil(actors.length / concurrency) * 10 + 30, revealDeadline: regStart + state.window + 3600, startTime: regStart + state.window + state.after + 7200 };
          if (!state.params.mode) state.params.batchSecs = 0;
          save();
        }
        const rc = await call('create', source, 'createEvent', [state.params, [{ price, supply: Math.max(5, Math.floor(actors.length * 0.4)), accessible: false }], ethers.keccak256(state.drawSeed)]);
        state.eventId = Number(parsed(rc, 'EventCreated')[0].args.eventId); state.deployBlock = rc.blockNumber;
        const previous = file; file = path.join(dir, `${network.name}-${state.eventId}.json`); save(); if (previous !== file) fs.unlinkSync(previous);
      }
      const eventId = state.eventId;
      console.log(`活動 #${eventId}：${actors.length} 人`);
      stage = '登記或下單';
      const maxDelay = Math.max(1, ...actors.map(a => a.regDelaySec));
      await parallel([...actors].sort((a, b) => a.regDelaySec - b.regDelaySec), concurrency, async a => {
        const id = `register:${a.id}`;
        if (state.skipped?.[id]) return;
        if (!state.actions[id]) await waitFor(b => b.timestamp >= state.params.regStart + compress(a.regDelaySec, maxDelay, state.window));
        const p = await makePass(a.id), args = [eventId, p.nullifier, p.expiry, p.sig, { value: price }];
        if (state.params.mode) args.splice(1, 0, 0, 1);
        // 沒趕上：登記／開賣期間已結束（例如中斷很久才接續），或分批搶購前面的批次結算後票已賣完（SoldOut）。
        // 合約會拒絕，這是「沒登記到／沒買到」，不是失敗。
        const closed = async () => {
          if ((await latest()).timestamp >= state.params.regEnd - 2) return true;
          if (!state.params.mode) return false;
          const z = (await ft.getZones(eventId))[0]; return z.issued >= z.supply;
        };
        const skip = () => { (state.skipped ||= {})[id] = true; save(); };
        if (!state.actions[id]?.done && await closed()) return skip();
        try { await call(id, wallet(a.id), state.params.mode ? 'order' : 'register', args); }
        catch (e) { if (await closed()) return skip(); throw e; }
      });
      stage = '抽選或分批結算';
      await waitFor(b => b.timestamp > state.params.regEnd);
      if (state.params.mode) {
        while ((await ft.settlement(eventId)).cursor < await ft.ordersLength(eventId)) {
          const s = await ft.settlement(eventId);
          if (s.anchorBlock > 0n) await waitFor(b => BigInt(b.number) > s.anchorBlock);
          try { await call(`settle:${s.cursor}:${s.segEnd}:${s.anchorBlock}`, source, 'settleBatch', [eventId, 100]); }
          catch { if ((await ft.settlement(eventId)).cursor < await ft.ordersLength(eventId)) throw Error(); }
        }
      } else {
        if ((await ft.statusOf(eventId)) < 2n) await call('close', source, 'closeRegistration', [eventId]);
        if ((await ft.statusOf(eventId)) === 2n) {
          const [info] = await ft.getEventInfo(eventId); await waitFor(b => BigInt(b.number) > info.drawBlock);
          await call('reveal', source, 'revealSeed', [eventId, state.drawSeed]);
        }
        while ((await ft.statusOf(eventId)) === 3n) { const [info] = await ft.getEventInfo(eventId); await call(`draw:${info.drawCursor}`, source, 'draw', [eventId, 100]); }
      }
      state.afterStart ||= (await latest()).timestamp; save();
      stage = '領票、釋出、轉讓與回收情境';
      const maxAfter = Math.max(1, ...actors.map(a => a.claimDelaySec + (a.releaseAfterClaimSec || a.transfer?.afterSec || 0)), ...actors.map(a => a.sweep?.afterSec || 0));
      const post = [], scheduled = new Set();
      const at = value => state.afterStart + compress(value, maxAfter, state.after);
      async function enqueueAcquired() {
        await refreshTokens();
        for (const a of actors) if (state.tokens[a.id] && !scheduled.has(a.id)) {
          scheduled.add(a.id);
          const acquiredAt = state.acquiredAt[a.id];
          if (a.releaseAfterClaimSec != null) post.push({ when: acquiredAt + compress(a.releaseAfterClaimSec, maxAfter, state.after), kind: 'release', actor: a });
          if (a.transfer) post.push({ when: acquiredAt + compress(a.transfer.afterSec, maxAfter, state.after), kind: 'transfer', actor: a });
        }
      }
      if (!state.params.mode) {
        const entries = await ft.getQueue(eventId, 0, 0, actors.length);
        for (const a of actors) {
          const position = entries.findIndex(e => e.wallet.toLowerCase() === wallet(a.id).address.toLowerCase());
          if (position < 0) throw Error();
          const entry = entries[position];
          if (!entry.settled && !entry.withdrawn && (entry.assigned !== 255n || a.leaveQueue)) post.push({ when: at(a.claimDelaySec), kind: entry.assigned !== 255n ? 'claim' : 'leave', actor: a, position });
        }
      }
      for (const a of actors) if (a.sweep) post.push({ when: at(a.sweep.afterSec), kind: 'sweep', actor: a });
      await enqueueAcquired();
      // 動態插入候補配對後的操作，保持領票、釋出與回收的真正先後關係。
      while (post.length) {
        post.sort((a, b) => a.when - b.when);
        const action = post.shift(), a = action.actor, w = wallet(a.id), token = state.tokens[a.id];
        await waitFor(b => b.timestamp >= action.when);
        if (action.kind === 'claim' || action.kind === 'leave') {
          const entry = (await ft.getQueue(eventId, 0, action.position, 1))[0];
          if (!entry.settled && !entry.withdrawn) {
            if (action.kind === 'claim') await call(`claim:${a.id}`, w, 'claim', [eventId, action.position]);
            else await call(`leave:${a.id}`, w, 'leaveQueue', [eventId, 0, action.position]);
          }
        } else if (action.kind === 'release') {
          if (state.actions[`release:${a.id}`]) await call(`release:${a.id}`, w, 'releaseToPool', [token]);
          else {
            const t = await ft.tickets(token);
            if (!t.inPool && (await ft.ownerOf(token)).toLowerCase() === w.address.toLowerCase()) await call(`release:${a.id}`, w, 'releaseToPool', [token]);
          }
        } else if (action.kind === 'transfer') {
          const buyerId = `buyer:${a.id}`, buyer = wallet(buyerId);
          await transfer(`buyer-gas:${a.id}`, source, buyer.address, reserve);
          await call(`offer:${a.id}`, w, 'offerToFriend', [token, buyer.address, 0]);
          const p = await makePass(buyerId);
          await call(`accept:${a.id}`, buyer, 'acceptFriendOffer', [token, p.nullifier, p.expiry, p.sig]);
        } else {
          if (await ft.credits(w.address) > 0n) await call(`sweep-withdraw:${a.id}`, w, 'withdraw', []);
          const balance = await provider.getBalance(w.address), wanted = scaled(a.sweep.wei), available = down(balance - reserve / 4n);
          if (available > 0n) await transfer(`sweep:${a.id}`, w, wallet('collector').address, wanted < available ? wanted : available);
        }
        await enqueueAcquired();
      }
      stage = '同步與風險統計';
      try {
        const risk = riskClient(ai, source, eventId); await risk('POST', '/recompute');
        const end = await provider.getBlockNumber(); let synced = false;
        for (let i = 0; i < 60; i++) { const h = await request(ai, '/v1/health', 'GET'); if (h.chainSync?.logsCursor > end && h.chainSync?.scanCursor > end) { synced = true; break; } await pause(); }
        if (!synced) throw Error();
        const missed = actors.filter(a => state.skipped?.[`register:${a.id}`]).length;
        if (missed) console.log(`沒趕上登記或下單（期間結束或票已賣完）：${missed} 人，不列入統計`);
        const flagged = reportRisk(await risk('GET'), actors.filter(a => !state.skipped?.[`register:${a.id}`]).map(a => ({ ...a, w: wallet(a.id) })), new Set(Object.keys(state.tokens)), Number(env.ATTACK_FUNDING_GAP_SEC || 0) >= 3600 ? [] : ['solo']);
        if (flagged) process.exitCode = 1;
        state.reported = true; save();
      } catch { console.error('風險統計階段失敗，繼續回收測試幣'); process.exitCode = 1; }
    }
    stage = '回收所有測試錢包';
    // 未領票與候補押金先退出；已售出的票款留在活動，不擅自取消活動。
    if (state.eventId && !state.params.mode) {
      const entries = await ft.getQueue(state.eventId, 0, 0, actors.length);
      for (let i = 0; i < entries.length; i++) if (!entries[i].settled && !entries[i].withdrawn) {
        const a = actors.find(a => wallet(a.id).address.toLowerCase() === entries[i].wallet.toLowerCase());
        if (a) await call(`refund-leave:${a.id}`, wallet(a.id), 'leaveQueue', [state.eventId, 0, i]);
      }
    }

    for (const id of allIds) {
      const w = wallet(id), credits = await ft.credits(w.address);
      if (credits > 0n) {
        const b = await provider.getBalance(w.address);
        if (b < reserve / 4n) await transfer(`refund-gas:${id}`, source, w.address, reserve / 4n);
        await call(`withdraw:${id}`, w, 'withdraw', []);
      }
      const b = await provider.getBalance(w.address), fees = await provider.getFeeData(), fee = fees.gasPrice || fees.maxFeePerGas;
      const value = down(b - fee * 21000n);
      if (value > 0n) await transaction(`refund:${id}`, w, async () => ({ to: sourceAddress, value, gasLimit: 21000n, gasPrice: fee, type: 0 }));
    }
    state.refunded = true; state.complete = env.ATTACK_REFUND_ONLY === '1' || !!state.reported; save();
    const actions = Object.values(state.actions).filter(a => a.fee != null);
    console.log(`交易總數 ${actions.length}；手續費 ${ethers.formatEther(actions.reduce((n, a) => n + BigInt(a.fee), BigInt(state.failedFees || 0)))} MEC；淨花費 ${ethers.formatEther(BigInt(state.initialBalance) - await provider.getBalance(sourceAddress))} MEC`);
    if (state.eventId) console.log(`${env.WEB_URL || 'http://localhost:5173'}/org/${state.eventId}/risk`);
  } finally { fs.unlinkSync(lock); }
}
main().catch((e) => {
  // 錯誤代碼不含交易內容，測試網上也印，否則無從判斷原因；數字代碼是節點回的 JSON-RPC 錯誤，附上節點訊息的開頭
  const why = typeof e?.code === 'string' ? `（${e.code}）` : typeof e?.code === 'number' ? `（節點錯誤 ${e.code}：${String(e.message).slice(0, 160)}）` : '';
  console.error(`攻擊重播失敗：${stage}${why}。可接續或使用 ATTACK_REFUND_ONLY=1 回收。`);
  // 原始例外可能含完整交易或簽章：只在本機鏈排練時、明確要求才印
  if (process.env.ATTACK_DEBUG === '1' && hre.network.name === 'localhost') console.error(e);
  process.exitCode = 1;
});
