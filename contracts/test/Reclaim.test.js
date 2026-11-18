const { expect } = require('chai');
const { ethers } = require('hardhat');
const { loadFixture, time } = require('@nomicfoundation/hardhat-network-helpers');
const { deployFixture, PRICE } = require('./helpers');
const { batch, buy, holder, give, queue } = require('./wp1-helpers');
const { KIND, makeAction, signAction } = require('../lib/relay');

describe('C-3 取回候補池票券', function () {
  async function released(f, overrides = {}) {
    const ev = await batch(f, overrides); const [t] = await buy(f, ev, 0);
    await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
    return { ev, t };
  }
  async function enter(f, ev, t) {
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const s = await f.checkInSig(f.fans[0], t.tokenId);
    await f.ft.connect(f.gate).checkIn(t.tokenId, s.window, s.sig);
    expect((await f.ft.tickets(t.tokenId)).used).to.equal(true);
  }
  it('C3-a 取回恢復持有、移除池中票、發事件並可入場', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    const n = await holder(f, ev, 0); const rev = await f.ft.revenue(ev.eventId);
    expect((await f.ft.tickets(t.tokenId)).holder).to.equal(n);
    expect(await f.ft.held(ev.eventId, n)).to.equal(0n);
    await expect(f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0)).to.emit(f.ft, 'TicketReclaimed').withArgs(ev.eventId, t.tokenId, n, f.fans[0].address);
    expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[0].address);
    expect(await f.ft.held(ev.eventId, n)).to.equal(1n);
    expect(await f.ft.bought(ev.eventId, n)).to.equal(1n);
    expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(0n);
    expect(await f.ft.poolSeller(t.tokenId)).to.equal(ethers.ZeroAddress);
    expect(await f.ft.revenue(ev.eventId)).to.equal(rev);
    await enter(f, ev, t); await f.assertSolvent([ev.eventId]);
  });
  it('C3-b 非釋出者、原始票、退票與被取消的票不能取回', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    await expect(f.ft.connect(f.fans[1]).reclaimFromPool(t.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'NotHolder');
    await expect(f.ft.reclaimFromPool(9999, 0)).to.be.revertedWithCustomError(f.ft, 'NotHolder');
    const [r] = await buy(f, ev, 1); await f.ft.connect(f.organizer).revokeTicket(r.tokenId, 1);
    await expect(f.ft.connect(f.fans[1]).reclaimFromPool(r.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'NotHolder');
    const [u] = await buy(f, ev, 2); await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, ev.params.regEnd, 0, 1);
    await f.ft.connect(f.fans[2]).returnTicket(u.tokenId);
    await expect(f.ft.connect(f.fans[2]).reclaimFromPool(u.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'NotHolder');
    const drawn = await f.setupDrawn({ supply: 1, nFans: 1 });
    await f.ft.connect(drawn.winners[0].signer).leaveQueue(drawn.ev.eventId, 0, 0);
    const [original] = await f.ft.getPool(drawn.ev.eventId, 0);
    await expect(f.ft.connect(drawn.winners[0].signer).reclaimFromPool(original, 0)).to.be.revertedWithCustomError(f.ft, 'NotHolder');
    await f.assertSolvent([ev.eventId, drawn.ev.eventId]);
  });
  it('C3-c 錯誤位置與已配對的票回 WrongStatus，直接呼叫模組也失敗', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    await expect(f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 1)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    const [u] = await buy(f, ev, 1); // 取得原本釋出的票，池頭已前進
    await expect(f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.ft.connect(f.fans[1]).releaseToPool(u.tokenId);
    await expect(f.ft.connect(f.fans[1]).reclaimFromPool(u.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.ft.connect(f.fans[1]).reclaimFromPool(u.tokenId, 1);
    const [extra] = await buy(f, ev, 2);
    await f.ft.connect(f.fans[1]).releaseToPool(u.tokenId);
    await f.ft.connect(f.fans[2]).releaseToPool(extra.tokenId);
    await expect(f.ft.connect(f.fans[2]).reclaimFromPool(extra.tokenId, 1)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    const relay = await ethers.getContractAt('FairTicketRelay', await f.sales.relay());
    await expect(relay.reclaimFromPool(extra.tokenId, 0)).to.be.revertedWithCustomError(relay, 'WrongStatus');
    await f.assertSolvent([ev.eventId]);
  });
  it('C3-d 池中 A、B、C 取回 B 後依序配出 A、C', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 3 });
    const ts = await buy(f, ev, 0, 3);
    for (const t of ts) await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
    await f.ft.connect(f.fans[0]).reclaimFromPool(ts[1].tokenId, 1);
    expect(await f.ft.getPool(ev.eventId, 0)).to.deep.equal([ts[0].tokenId, ts[2].tokenId]);
    await time.increaseTo(ev.params.regEnd); await queue(f, ev, 1); await queue(f, ev, 2);
    expect(await f.ft.ownerOf(ts[0].tokenId)).to.equal(f.fans[1].address);
    expect(await f.ft.ownerOf(ts[2].tokenId)).to.equal(f.fans[2].address);
    expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(0n);
    await f.assertSolvent([ev.eventId]);
  });
  it('C3-e 開始後仍可取回並入場', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    await time.increaseTo(ev.params.startTime); await f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0);
    await enter(f, ev, t); await f.assertSolvent([ev.eventId]);
  });
  it('C3-f 取消後不能取回，仍退原價給釋出者', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
    await expect(f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.ft.refundCancelledTicket(t.tokenId);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
    await f.assertSolvent([ev.eventId]);
  });
  it('C3-g 釋出後受讓至上限不能取回', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 1 });
    const [t] = await buy(f, ev, 0); const [u] = await buy(f, ev, 1);
    await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId); await give(f, ev, u.tokenId, 1, 0);
    await expect(f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await f.assertSolvent([ev.eventId]);
  });
  it('C3-h kind 8 代付取回，記錄簽章者且不可重送', async function () {
    const f = await loadFixture(deployFixture); const { ev, t } = await released(f);
    const a = makeAction(KIND.reclaim, { a: t.tokenId, b: 0, nonce: 0, deadline: (await time.latest()) + 600 });
    const sig = await signAction(f.fans[0], { chainId: f.chainId, contract: f.contract }, a);
    await expect(f.ft.connect(f.outsider).execute(a, sig)).to.emit(f.ft, 'ActionRelayed').withArgs(f.fans[0].address, 8, 0, f.outsider.address);
    expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[0].address);
    await expect(f.ft.execute(a, sig)).to.be.revertedWithCustomError(f.ft, 'BadSignature');
    await f.assertSolvent([ev.eventId]);
  });
  it('C3-i F-02 停售未售完、無候補仍可取回，票款與額度不變', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f); const [t] = await buy(f, ev, 0);
    await time.increaseTo(ev.params.regEnd); await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
    await f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0);
    expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[0].address);
    expect(await f.ft.revenue(ev.eventId)).to.equal(PRICE);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(0n);
    expect(await f.ft.bought(ev.eventId, await holder(f, ev, 0))).to.equal(1n);
    await f.assertSolvent([ev.eventId]);
  });
});
