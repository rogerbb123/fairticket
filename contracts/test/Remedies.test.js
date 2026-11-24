// 2026-11-23 審查修正：轉讓抽成在活動取消時退回、候補池卡住時手動配對、申訴成功後恢復購票資格
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { loadFixture, time, setBalance } = require('@nomicfoundation/hardhat-network-helpers');
const { deployFixture, PRICE } = require('./helpers');
const { batch, buy, holder, give } = require('./wp1-helpers');

const ROYALTY = (PRICE * 500n) / 10000n; // helpers 預設抽成 5%

describe('審查修正（2026-11-23）', function () {
  describe('轉讓抽成留在票款', function () {
    it('指定轉讓後活動取消：受讓者拿回原價，原持有人拿回抽成，主辦方拿不到錢', async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      const friend = f.fans[12];
      await f.ft.connect(winners[0].signer).offerToFriend(tokenId, friend.address, PRICE);
      const p = await f.makePass(friend, 'did:me:friend', ev.eventId);
      await f.ft.connect(friend).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig, { value: PRICE });
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE - ROYALTY);
      expect(await f.ft.credits(f.organizer.address)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);

      await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
      await f.ft.refundCancelledTicket(tokenId);
      await f.ft.refundReturnFee(ev.eventId, winners[0].signer.address);
      expect(await f.ft.credits(friend.address)).to.equal(PRICE);
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
      expect(await f.ft.credits(f.organizer.address)).to.equal(0n);
      expect(await f.ft.revenue(ev.eventId)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });

    it('釋出被候補接手後活動取消：抽成退回賣家；候補接手者拿回原價', async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(winners[0].signer).releaseToPool(tokenId);
      expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
      await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
      await f.ft.refundCancelledTicket(tokenId);
      await f.ft.refundReturnFee(ev.eventId, winners[0].signer.address);
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
      expect(await f.ft.credits(waitlist[0].signer.address)).to.equal(PRICE);
      await f.assertSolvent([ev.eventId]);
    });

    it('活動照常舉行：抽成在活動開始後和票款一起結算給主辦方', async function () {
      const f = await loadFixture(deployFixture);
      const ev = await batch(f, { zones: [{ price: PRICE, supply: 1 }] });
      const [t] = await buy(f, ev, 0);
      const n0 = await holder(f, ev, 0);
      await give(f, ev, t.tokenId, 0, 1); // 0 元轉讓：抽成 0
      await f.ft.connect(f.fans[1]).offerToFriend(t.tokenId, f.fans[2].address, PRICE);
      const n2 = (await f.makePass(f.fans[2], 'did:wp1:2', ev.eventId));
      await f.ft.connect(f.fans[2]).acceptFriendOffer(t.tokenId, n2.nullifier, n2.expiry, n2.sig, { value: PRICE });
      expect(await f.ft.returnFees(ev.eventId, f.fans[1].address)).to.equal(ROYALTY);
      expect(n0).to.not.equal(n2.nullifier);
      await time.increaseTo(ev.params.startTime);
      await expect(f.ft.connect(f.organizer).settleRevenue(ev.eventId))
        .to.emit(f.ft, 'RevenueSettled').withArgs(ev.eventId, f.organizer.address, PRICE + ROYALTY);
      await f.assertSolvent([ev.eventId]);
    });
  });

  describe('候補池手動配對（keeper）', function () {
    it('候補名單前面有超過 20 位已退出的人：釋出時自動配對走不到，matchPool 補上', async function () {
      const f = await loadFixture(deployFixture);
      const ev = await batch(f, { zones: [{ price: PRICE, supply: 1 }], maxPerPerson: 1 });
      const [t] = await buy(f, ev, 0); // 售完
      const people = [];
      for (let i = 0; i < 22; i++) {
        const w = ethers.Wallet.createRandom().connect(ethers.provider);
        await setBalance(w.address, ethers.parseEther('10'));
        await f.joinQueue(w, `did:stall:${i}`, ev.eventId, PRICE, 0);
        people.push(w);
      }
      for (let i = 0; i < 21; i++) await f.ft.connect(people[i]).leaveQueue(ev.eventId, 0, i);

      await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
      expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(1n); // 20 步都花在已退出的人身上
      await expect(f.ft.connect(f.outsider).matchPool(ev.eventId, 0, 100)).to.emit(f.ft, 'TicketMatched');
      expect(await f.ft.ownerOf(t.tokenId)).to.equal(people[21].address);
      expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });

    it('直接呼叫代付模組的 matchPool 失敗；活動取消後不能配對', async function () {
      const f = await loadFixture(deployFixture);
      const ev = await batch(f);
      const relay = await ethers.getContractAt('FairTicketRelay', await f.sales.relay());
      await expect(relay.matchPool(ev.eventId, 0, 10)).to.be.revertedWithCustomError(relay, 'WrongStatus');
      await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
      await expect(f.ft.matchPool(ev.eventId, 0, 10)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    });
  });

  describe('申訴成功：恢復購票資格（restoreEligibility）', function () {
    it('搶購：被取消後買不到；主辦方恢復後可以再買，同一次取消只能恢復一次', async function () {
      const f = await loadFixture(deployFixture);
      const ev = await batch(f, { maxPerPerson: 1 });
      const [t] = await buy(f, ev, 0);
      const n = await holder(f, ev, 0);
      await f.ft.connect(f.organizer).revokeTicket(t.tokenId, 1);
      expect(await f.ft.revocations(ev.eventId, n)).to.equal(1n);
      await expect(f.order(f.fans[0], 'did:wp1:0', ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');

      await expect(f.ft.connect(f.outsider).restoreEligibility(ev.eventId, n)).to.be.revertedWithCustomError(f.ft, 'NotOrganizer');
      await expect(f.ft.connect(f.organizer).restoreEligibility(ev.eventId, ethers.id('x'))).to.be.revertedWithCustomError(f.ft, 'InvalidParams');
      await expect(f.ft.connect(f.organizer).restoreEligibility(ev.eventId, n))
        .to.emit(f.ft, 'EligibilityRestored').withArgs(ev.eventId, n, f.organizer.address);
      expect(await f.ft.revocations(ev.eventId, n)).to.equal(0n);
      await expect(f.ft.connect(f.organizer).restoreEligibility(ev.eventId, n)).to.be.revertedWithCustomError(f.ft, 'InvalidParams');
      await f.order(f.fans[0], 'did:wp1:0', ev.eventId, 0, 1);
      await time.increase(ev.params.batchSecs + 1);
      await f.settleAll(ev.eventId);
      expect(await f.ft.held(ev.eventId, n)).to.equal(1n);
      await f.assertSolvent([ev.eventId]);
    });

    it('抽選：被取消後不能再候補；恢復後可以重新加入候補並配到票', async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn({ supply: 3, nFans: 4 });
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(f.organizer).revokeTicket(tokenId, 1);
      expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
      await expect(f.joinQueue(winners[0].signer, winners[0].did, ev.eventId)).to.be.revertedWithCustomError(f.ft, 'AlreadyJoined');
      const n = (await f.makePass(winners[0].signer, winners[0].did, ev.eventId)).nullifier;
      await f.ft.connect(f.organizer).restoreEligibility(ev.eventId, n);
      await f.joinQueue(winners[0].signer, winners[0].did, ev.eventId);
      // 有人放棄中籤 → 席次配給重新候補的人
      await f.ft.connect(winners[1].signer).leaveQueue(ev.eventId, 0, winners[1].position);
      expect(await f.ft.held(ev.eventId, n)).to.equal(1n);
      await f.assertSolvent([ev.eventId]);
    });

    it('活動開始後或取消後不能恢復', async function () {
      const f = await loadFixture(deployFixture);
      const ev = await batch(f);
      const [t] = await buy(f, ev, 0);
      const n = await holder(f, ev, 0);
      await f.ft.connect(f.organizer).revokeTicket(t.tokenId, 1);
      await time.increaseTo(ev.params.startTime);
      await expect(f.ft.connect(f.organizer).restoreEligibility(ev.eventId, n)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    });
  });
});
