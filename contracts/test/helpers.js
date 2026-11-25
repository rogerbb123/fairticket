const { ethers } = require("hardhat");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const hre = require("hardhat");
const { computeNullifier, signPass, signAccessPass, signCheckIn, windowOf } = require("../lib/signing");
const { deployFairTicket } = require("../lib/deploy");

const SALT = ethers.id("fairticket-test-salt");
const PRICE = ethers.parseEther("1");
const Status = { Created: 0n, Registering: 1n, Closed: 2n, Drawing: 3n, Drawn: 4n, Cancelled: 5n };
const Mode = { Lottery: 0, Batch: 1 };
const OrderState = { Pending: 0n, Filled: 1n, Refunded: 2n };

async function deployFixture() {
  const [admin, organizer, gate, outsider, ...fans] = await ethers.getSigners();
  const passSigner = ethers.Wallet.createRandom();
  const { ft, sales } = await deployFairTicket(hre, admin.address, passSigner.address, admin);
  const contract = await ft.getAddress();
  const { chainId } = await ethers.provider.getNetwork();

  /** 模擬身分驗證服務簽發通行證 */
  async function makePass(wallet, did, eventId, { expiry, signer = passSigner, passEventId, chain, passContract = contract, access = false } = {}) {
    const address = typeof wallet === "string" ? wallet : wallet.address;
    const nullifier = computeNullifier(SALT, did, eventId);
    const exp = expiry ?? (await time.latest()) + 300;
    const sig = await (access ? signAccessPass : signPass)(signer, {
      wallet: address,
      nullifier,
      eventId: passEventId ?? eventId,
      expiry: exp,
      chainId: chain ?? chainId,
      contract: passContract,
    });
    return { nullifier, expiry: exp, sig };
  }

  /** 把舊版扁平參數（price、supply…）轉成 createEvent(EventParams, ZoneParams[], seedCommit) */
  function toChainParams(params) {
    const { price, supply, zones, ...rest } = params;
    const p = { mode: Mode.Lottery, transferLimit: 1, onePerHolder: false, batchSecs: 0, ...rest };
    return { p, zones: (zones || [{ price, supply }]).map((z) => ({ accessible: false, ...z })) };
  }

  async function sendCreate(params, commit) {
    const { p, zones } = toChainParams(params);
    const tx = await ft.connect(organizer).createEvent(p, zones, commit);
    const rc = await tx.wait();
    const log = rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "EventCreated");
    return log.args.eventId;
  }

  /**
   * 目前的鏈上時間。先出一個區塊再讀：loadFixture 還原快照後，time.latest() 是快照當時的時間，
   * 但下一筆交易的區塊時間會加上這段期間經過的真實時間；測試跑得慢時（超過 10 秒）regStart 就已經過了。
   */
  async function chainNow() {
    await mine();
    return time.latest();
  }

  async function createEvent(overrides = {}) {
    const now = await chainNow();
    const params = {
      price: PRICE,
      supply: 3,
      maxPerPerson: 1,
      royaltyBps: 500,
      regStart: now + 10,
      regEnd: now + 3600,
      revealDeadline: now + 7200,
      startTime: now + 86400,
      ...overrides,
    };
    const seed = ethers.hexlify(ethers.randomBytes(32));
    const commit = ethers.keccak256(seed);
    const eventId = await sendCreate(params, commit);
    return { eventId, seed, params };
  }

  /** 分批搶購活動：預設三個票區、每批 10 秒、開賣後 1 小時停售 */
  async function createBatch(overrides = {}) {
    const now = await chainNow();
    const params = {
      mode: Mode.Batch,
      zones: [
        { price: PRICE * 3n, supply: 2 },
        { price: PRICE * 2n, supply: 3 },
        { price: PRICE, supply: 5 },
      ],
      maxPerPerson: 4,
      royaltyBps: 500,
      transferLimit: 1,
      onePerHolder: false,
      batchSecs: 10,
      regStart: now + 100,
      regEnd: now + 3700,
      revealDeadline: 0,
      startTime: now + 86400,
      ...overrides,
    };
    const eventId = await sendCreate(params, ethers.ZeroHash);
    return { eventId, params };
  }

  async function order(fan, did, eventId, zone, qty, { value, access = false } = {}) {
    const p = await makePass(fan, did, eventId, { access });
    const zones = await ft.getZones(eventId);
    return ft.connect(fan).order(eventId, zone, qty, p.nullifier, p.expiry, p.sig, { value: value ?? zones[zone].price * BigInt(qty) });
  }

  /** 讓目前時間進入下一批之後，結算所有已結束的批次 */
  async function settleAll(eventId, steps = 50) {
    for (let guard = 0; guard < 200; guard++) {
      const s = await ft.settlement(eventId);
      if (s.cursor >= (await ft.ordersLength(eventId))) return;
      await ft.connect(outsider).settleBatch(eventId, steps);
    }
    throw new Error("settleAll 超過次數");
  }

  async function register(fan, did, eventId, value = PRICE) {
    const p = await makePass(fan, did, eventId);
    return ft.connect(fan).register(eventId, p.nullifier, p.expiry, p.sig, { value });
  }

  async function joinQueue(fan, did, eventId, value = PRICE, zone = 0) {
    const p = await makePass(fan, did, eventId);
    return ft.connect(fan).joinQueue(eventId, zone, p.nullifier, p.expiry, p.sig, { value });
  }

  async function closeAndReveal(ev) {
    await time.increaseTo(ev.params.regEnd);
    await ft.closeRegistration(ev.eventId);
    await mine(6);
    await ft.connect(organizer).revealSeed(ev.eventId, ev.seed);
  }

  async function drawAll(ev, steps = 50) {
    await closeAndReveal(ev);
    while ((await ft.statusOf(ev.eventId)) === Status.Drawing) {
      await ft.draw(ev.eventId, steps);
    }
  }

  /** 建立活動、讓 nFans 位粉絲登記並完成抽選 */
  async function setupDrawn({ supply = 3, nFans = 6, ...overrides } = {}) {
    const ev = await createEvent({ supply, ...overrides });
    await time.increaseTo(ev.params.regStart);
    const people = fans.slice(0, nFans).map((s, i) => ({ signer: s, did: `did:me:fan${i}` }));
    for (const p of people) await register(p.signer, p.did, ev.eventId);
    await drawAll(ev);
    const order = await ft.getQueue(ev.eventId, 0, 0, 1000);
    const byWallet = (addr) => people.find((p) => p.signer.address === addr);
    const winners = order.slice(0, supply).map((e, i) => ({ ...byWallet(e.wallet), position: i }));
    const waitlist = order.slice(supply).map((e, i) => ({ ...byWallet(e.wallet), position: supply + i }));
    return { ev, people, order, winners, waitlist };
  }

  async function claimTicket(ev, winner) {
    const rc = await (await ft.connect(winner.signer).claim(ev.eventId, winner.position)).wait();
    const log = rc.logs.map((l) => ft.interface.parseLog(l)).find((l) => l && l.name === "TicketClaimed");
    return log.args.tokenId;
  }

  async function checkInSig(holder, tokenId, at) {
    const window = windowOf(at ?? (await time.latest()));
    const sig = await signCheckIn(holder, { tokenId, window, chainId, contract });
    return { window, sig };
  }

  /** T-19：合約餘額 = 所有待提領款項 + 各活動代管金額 */
  async function assertSolvent(eventIds) {
    const balance = await ethers.provider.getBalance(contract);
    let escrow = 0n;
    for (const id of eventIds) escrow += await ft.escrow(id);
    const credits = await ft.totalCredits();
    if (balance !== credits + escrow) {
      throw new Error(`資金不守恆：balance=${balance} credits=${credits} escrow=${escrow}`);
    }
  }

  return {
    ft, sales, admin, organizer, gate, outsider, fans, passSigner, chainId, contract,
    makePass, createEvent, createBatch, order, settleAll, register, joinQueue, closeAndReveal, drawAll, setupDrawn, claimTicket, checkInSig, assertSolvent,
  };
}

module.exports = { deployFixture, SALT, PRICE, Status, Mode, OrderState };
