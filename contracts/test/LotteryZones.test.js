const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE, Status } = require("./helpers");
const { shuffle, computeRandomness, allocate, NONE } = require("../lib/lottery");

// 多票區抽選＋志願序：開獎時依洗牌順序配位，第一志願滿了改配第二志願；配到較便宜的票區退差額
describe("多票區抽選（第一、第二志願）", function () {
  const A = PRICE * 2n; // 搖滾區
  const B = PRICE;      // 看台區

  async function setup(f, prefs) {
    const ev = await f.createEvent({ zones: [{ price: A, supply: 2 }, { price: B, supply: 3 }] });
    await time.increaseTo(ev.params.regStart);
    const people = prefs.map(([p1, p2], i) => ({ signer: f.fans[i], did: `did:me:z${i}`, pref1: p1, pref2: p2 }));
    for (const p of people) {
      const pass = await f.makePass(p.signer, p.did, ev.eventId);
      const value = p.pref2 === NONE ? (p.pref1 === 0 ? A : B) : A; // 預付較高的志願
      await f.ft.connect(p.signer).registerZones(ev.eventId, p.pref1, p.pref2, pass.nullifier, pass.expiry, pass.sig, { value });
    }
    await f.drawAll(ev);
    const queue = await f.ft.getQueue(ev.eventId, 0, 0, 100);
    return { ev, people, queue };
  }

  it("志願不合理、金額不是較高的志願票價 → 失敗", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createEvent({ zones: [{ price: A, supply: 2 }, { price: B, supply: 3 }] });
    await time.increaseTo(ev.params.regStart);
    const p = await f.makePass(f.fans[0], "did:x", ev.eventId);
    const reg = (p1, p2, value) => f.ft.connect(f.fans[0]).registerZones(ev.eventId, p1, p2, p.nullifier, p.expiry, p.sig, { value });
    await expect(reg(2, NONE, B)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(reg(0, 0, A)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(reg(1, 0, B)).to.be.revertedWithCustomError(f.ft, "WrongPayment"); // 要付 A、B 中較高的
    await reg(1, 0, A);
  });

  it("開獎配位與公開資料重算一致（洗牌＋志願配位）", async function () {
    const f = await loadFixture(deployFixture);
    const prefs = [[0, 1], [0, 1], [0, NONE], [0, 1], [1, NONE], [1, 0], [0, NONE], [1, NONE]];
    const { ev, people, queue } = await setup(f, prefs);
    const [info] = await f.ft.getEventInfo(ev.eventId);
    expect(info.randomness).to.equal(computeRandomness(ev.seed, (await ethers.provider.getBlock(Number(info.drawBlock))).hash));
    const regs = await f.ft.queryFilter(f.ft.filters.Registered(ev.eventId));
    const original = regs.sort((a, b) => Number(a.args.position) - Number(b.args.position))
      .map((l) => ({ wallet: l.args.wallet, pref1: Number(l.args.pref1), pref2: Number(l.args.pref2) }));
    const order = shuffle(original, info.randomness);
    expect(queue.map((e) => e.wallet)).to.deep.equal(order.map((o) => o.wallet));
    const expected = allocate(order, [2, 3]);
    expect(queue.map((e) => Number(e.assigned))).to.deep.equal(expected);
    expect(info.winners).to.equal(BigInt(expected.filter((a) => a !== NONE).length));
    expect(expected.filter((a) => a === 0).length).to.equal(2);
    expect(people.length).to.equal(8);

    // Exercise the Web/CLI verifier against real contract reads and logs on Hardhat.
    await (await f.joinQueue(f.outsider, "did:me:late", ev.eventId, B, 1)).wait();
    const { verifyDraw } = await import("../../web/src/lib/drawVerification.js");
    const verification = await verifyDraw({
      contract: f.ft, provider: ethers.provider, eventId: ev.eventId, chainId: 31337,
    });
    expect(verification.status, verification.message).to.equal("verified");
    expect(verification.alloc).to.deep.equal(expected);
    expect(verification.lateJoins).to.equal(1);
  });

  it("中籤者領票：配到第二志願（較便宜）時退回差額，票在配到的票區", async function () {
    const f = await loadFixture(deployFixture);
    const prefs = [[0, 1], [0, 1], [0, 1], [0, 1], [0, 1]]; // 5 人都想要搖滾區，只有 2 張 → 3 人配到看台區
    const { ev, people, queue } = await setup(f, prefs);
    const byWallet = (w) => people.find((p) => p.signer.address === w);
    for (const [pos, en] of queue.entries()) {
      const p = byWallet(en.wallet);
      const rc = await (await f.ft.connect(p.signer).claim(ev.eventId, pos)).wait();
      const tokenId = rc.logs.map((l) => f.ft.interface.parseLog(l)).find((l) => l?.name === "TicketClaimed").args.tokenId;
      const t = await f.ft.tickets(tokenId);
      expect(Number(t.zone)).to.equal(Number(en.assigned));
      expect(await f.ft.credits(p.signer.address)).to.equal(Number(en.assigned) === 1 ? A - B : 0n);
    }
    await f.assertSolvent([ev.eventId]);
  });

  it("候補依志願配對：看台區釋出的票，跳過只想要搖滾區的人，配給第一位想要看台區的候補，並退差額", async function () {
    const f = await loadFixture(deployFixture);
    // 3 人只要搖滾區（2 張 → 1 人候補）、4 人要看台區（3 張 → 1 人候補）、1 人搖滾→看台
    const prefs = [[0, NONE], [0, NONE], [0, NONE], [1, NONE], [1, NONE], [1, NONE], [1, NONE], [0, 1]];
    const { ev, people, queue } = await setup(f, prefs);
    const byWallet = (w) => people.find((p) => p.signer.address === w);
    const waiting = queue.map((e, pos) => ({ e, pos })).filter((x) => Number(x.e.assigned) === NONE);
    const wantsB = waiting.find((x) => Number(x.e.pref1) === 1 || Number(x.e.pref2) === 1);
    // 找一位配到看台區的中籤者領票後釋出
    const winB = queue.map((e, pos) => ({ e, pos })).find((x) => Number(x.e.assigned) === 1);
    const seller = byWallet(winB.e.wallet);
    const rc = await (await f.ft.connect(seller.signer).claim(ev.eventId, winB.pos)).wait();
    const tokenId = rc.logs.map((l) => f.ft.interface.parseLog(l)).find((l) => l?.name === "TicketClaimed").args.tokenId;
    const before = await f.ft.credits(wantsB.e.wallet);
    await f.ft.connect(seller.signer).releaseToPool(tokenId);
    expect(await f.ft.ownerOf(tokenId)).to.equal(wantsB.e.wallet);
    const paid = Number(wantsB.e.pref2) === NONE ? (Number(wantsB.e.pref1) === 0 ? A : B) : A;
    expect((await f.ft.credits(wantsB.e.wallet)) - before).to.equal(paid - B);
    await f.assertSolvent([ev.eventId]);
  });

  it("單一票區的抽選行為不變：前 N 名中籤，其餘依序候補", async function () {
    const f = await loadFixture(deployFixture);
    const { order } = await f.setupDrawn({ supply: 3, nFans: 6 });
    expect(order.map((e) => Number(e.assigned))).to.deep.equal([0, 0, 0, NONE, NONE, NONE]);
  });
});
