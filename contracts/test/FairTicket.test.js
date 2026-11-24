const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE, Status } = require("./helpers");
const { shuffle, computeRandomness } = require("../lib/lottery");

describe("FairTicket 合約單元測試（規格書 17.1）", function () {
  // ───────────── 活動管理 EV ─────────────
  describe("活動管理", function () {
    it("EV-1：參數不合理時建立失敗", async function () {
      const f = await loadFixture(deployFixture);
      await expect(f.createEvent({ supply: 0 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createEvent({ maxPerPerson: 0 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createEvent({ royaltyBps: 1001 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      const now = await time.latest();
      await expect(f.createEvent({ regStart: now + 100, regEnd: now + 50 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    });

    it("EV-1、EV-2：建立後鏈上可查到所有參數與種子承諾", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent({ supply: 10, royaltyBps: 300 });
      const [info] = await f.ft.getEventInfo(ev.eventId);
      expect(info.organizer).to.equal(f.organizer.address);
      const [zone] = await f.ft.getZones(ev.eventId);
      expect(zone.price).to.equal(PRICE);
      expect(zone.supply).to.equal(10);
      expect(info.royaltyBps).to.equal(300);
      expect(info.seedCommit).to.equal(ethers.keccak256(ev.seed));
    });

    it("EV-6：登記開始後不得修改票價與上限", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await f.ft.connect(f.organizer).updateEventParams(ev.eventId, 0, PRICE * 2n, 5, 1);
      await time.increaseTo(ev.params.regStart);
      await expect(f.ft.connect(f.organizer).updateEventParams(ev.eventId, 0, PRICE, 5, 2)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("EV-3：只有主辦方能指定驗票錢包", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await expect(f.ft.connect(f.outsider).setGate(ev.eventId, f.gate.address, true)).to.be.revertedWithCustomError(f.ft, "NotOrganizer");
      await expect(f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true)).to.emit(f.ft, "GateUpdated");
      expect(await f.ft.isGate(ev.eventId, f.gate.address)).to.equal(true);
    });

    it("EV-5：主辦方取消活動後，所有已付款者都能領回全額", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn({ supply: 2, nFans: 4 });
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
      await f.ft.refundCancelledTicket(tokenId);
      await f.ft.refundCancelled(ev.eventId, 0, winners[1].position); // 未領票的中籤者
      for (const w of waitlist) await f.ft.refundCancelled(ev.eventId, 0, w.position);
      for (const p of [...winners, ...waitlist]) expect(await f.ft.credits(p.signer.address)).to.equal(PRICE);
      expect(await f.ft.escrow(ev.eventId)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });
  });

  // ───────────── 公平抽選 LT ─────────────
  describe("公平抽選", function () {
    it("T-01：有效通行證、正確金額在登記期間登記成功", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regStart);
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId)).to.emit(f.ft, "Registered");
      expect(await f.ft.queueLength(ev.eventId, 0)).to.equal(1n);
    });

    it("T-02：登記期間外登記失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.regEnd);
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("T-03：付款金額少於或多於票價失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regStart);
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId, PRICE - 1n)).to.be.revertedWithCustomError(f.ft, "WrongPayment");
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId, PRICE + 1n)).to.be.revertedWithCustomError(f.ft, "WrongPayment");
    });

    it("T-04：截止前呼叫結束登記失敗；結束後不能再登記", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regStart);
      await expect(f.ft.closeRegistration(ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.regEnd);
      await expect(f.ft.closeRegistration(ev.eventId)).to.emit(f.ft, "RegistrationClosed");
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("T-05：公開與承諾不符的種子失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regEnd);
      await f.ft.closeRegistration(ev.eventId);
      await mine(6);
      await expect(f.ft.connect(f.organizer).revealSeed(ev.eventId, ethers.id("wrong"))).to.be.revertedWithCustomError(f.ft, "SeedMismatch");
    });

    it("T-06：在開獎區塊之前公開種子失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regEnd);
      await f.ft.closeRegistration(ev.eventId);
      await expect(f.ft.connect(f.organizer).revealSeed(ev.eventId, ev.seed)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("T-07：逾期未公開種子後可取消，全員可退款", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regStart);
      for (let i = 0; i < 3; i++) await f.register(f.fans[i], `did:me:${i}`, ev.eventId);
      await time.increaseTo(ev.params.regEnd);
      await f.ft.closeRegistration(ev.eventId);
      await mine(6);
      await expect(f.ft.cancelIfNotRevealed(ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.revealDeadline + 1);
      await expect(f.ft.connect(f.organizer).revealSeed(ev.eventId, ev.seed)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await expect(f.ft.connect(f.outsider).cancelIfNotRevealed(ev.eventId)).to.emit(f.ft, "EventCancelled");
      expect(await f.ft.statusOf(ev.eventId)).to.equal(Status.Cancelled);
      for (let i = 0; i < 3; i++) await f.ft.refundCancelled(ev.eventId, 0, i);
      for (let i = 0; i < 3; i++) {
        const before = await ethers.provider.getBalance(f.fans[i].address);
        const rc = await (await f.ft.connect(f.fans[i]).withdraw()).wait();
        const after = await ethers.provider.getBalance(f.fans[i].address);
        expect(after - before + rc.gasUsed * rc.gasPrice).to.equal(PRICE);
      }
      await f.assertSolvent([ev.eventId]);
    });

    it("T-07b：超過 256 個區塊（區塊雜湊已消失）也視為逾期", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regEnd);
      await f.ft.closeRegistration(ev.eventId);
      await mine(300);
      await expect(f.ft.connect(f.organizer).revealSeed(ev.eventId, ev.seed)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await expect(f.ft.cancelIfNotRevealed(ev.eventId)).to.emit(f.ft, "EventCancelled");
    });

    it("T-08：每批 50 步分批排序，順序與鏈下重算一致", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent({ supply: 30 });
      await time.increaseTo(ev.params.regStart);
      const wallets = [];
      for (let i = 0; i < 120; i++) {
        const w = ethers.Wallet.createRandom().connect(ethers.provider);
        await f.admin.sendTransaction({ to: w.address, value: PRICE + ethers.parseEther("0.1") });
        wallets.push(w);
        await f.register(w, `did:me:bulk${i}`, ev.eventId);
      }
      const before = await f.ft.getQueue(ev.eventId, 0, 0, 1000);
      await f.closeAndReveal(ev);
      let batches = 0;
      while ((await f.ft.statusOf(ev.eventId)) === Status.Drawing) {
        await f.ft.draw(ev.eventId, 50);
        batches++;
      }
      expect(batches).to.equal(3);
      expect(await f.ft.statusOf(ev.eventId)).to.equal(Status.Drawn);

      const [info] = await f.ft.getEventInfo(ev.eventId);
      const blockHash = (await ethers.provider.getBlock(info.drawBlock)).hash;
      expect(computeRandomness(ev.seed, blockHash)).to.equal(info.randomness);
      const expected = shuffle(before.map((e) => e.wallet), info.randomness);
      const after = (await f.ft.getQueue(ev.eventId, 0, 0, 1000)).map((e) => e.wallet);
      expect(after).to.deep.equal(expected);
    });

    it("T-09：中籤者領票成功；第二次領票失敗", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      expect(await f.ft.ownerOf(tokenId)).to.equal(winners[0].signer.address);
      await expect(f.ft.connect(winners[0].signer).claim(ev.eventId, winners[0].position)).to.be.revertedWithCustomError(f.ft, "AlreadyClaimed");
    });

    it("T-10：未中籤者或非本人領票失敗", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      await expect(f.ft.connect(waitlist[0].signer).claim(ev.eventId, waitlist[0].position)).to.be.revertedWithCustomError(f.ft, "NotWinner");
      await expect(f.ft.connect(waitlist[0].signer).claim(ev.eventId, winners[0].position)).to.be.revertedWithCustomError(f.ft, "NotWinner");
    });
  });

  // ───────────── 候補池與轉讓 TR ─────────────
  describe("候補池與轉讓", function () {
    it("T-11：候補者退出，款項記入 credits，之後不會被配對", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      await f.ft.connect(waitlist[0].signer).leaveQueue(ev.eventId, 0, waitlist[0].position);
      expect(await f.ft.credits(waitlist[0].signer.address)).to.equal(PRICE);
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(winners[0].signer).releaseToPool(tokenId);
      expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[1].signer.address);
      await f.assertSolvent([ev.eventId]);
    });

    it("T-12：持票人釋出、候補有人 → 配給候補第一位，款項正確", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await expect(f.ft.connect(winners[0].signer).releaseToPool(tokenId))
        .to.emit(f.ft, "TicketReleased")
        .and.to.emit(f.ft, "TicketMatched");
      expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
      const royalty = (PRICE * 500n) / 10000n;
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE - royalty);
      expect(await f.ft.credits(f.organizer.address)).to.equal(0n); // 抽成留在票款，活動開始後結算
      expect(await f.ft.returnFees(ev.eventId, winners[0].signer.address)).to.equal(royalty);
      await f.assertSolvent([ev.eventId]);
    });

    it("T-13：持票人釋出、候補無人 → 留在池中；下一位加入候補者立即配對", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn({ supply: 3, nFans: 3 });
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(winners[0].signer).releaseToPool(tokenId);
      expect(await f.ft.ownerOf(tokenId)).to.equal(f.contract);
      expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(1n);
      const newcomer = f.fans[10];
      await expect(f.joinQueue(newcomer, "did:me:late", ev.eventId)).to.emit(f.ft, "TicketMatched");
      expect(await f.ft.ownerOf(tokenId)).to.equal(newcomer.address);
      await f.assertSolvent([ev.eventId]);
    });

    it("TR-2：抽選後加入候補；已持票或已在候補者加入失敗；未售出席次直接配給", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn({ supply: 5, nFans: 3 });
      await f.claimTicket(ev, winners[0]);
      await expect(f.joinQueue(winners[0].signer, winners[0].did, ev.eventId)).to.be.revertedWithCustomError(f.ft, "AlreadyJoined");
      expect(waitlist.length).to.equal(0);
      expect(await f.ft.unsold(BigInt(ev.eventId) << 8n)).to.equal(2n);
      await expect(f.joinQueue(f.fans[10], "did:me:late", ev.eventId)).to.emit(f.ft, "TicketMatched");
      expect(await f.ft.unsold(BigInt(ev.eventId) << 8n)).to.equal(1n);
      await f.assertSolvent([ev.eventId]);
    });

    it("T-14：活動開始後釋出失敗", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await time.increaseTo(ev.params.startTime);
      await expect(f.ft.connect(winners[0].signer).releaseToPool(tokenId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("TR-3：非持有人釋出失敗", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await expect(f.ft.connect(winners[1].signer).releaseToPool(tokenId)).to.be.revertedWithCustomError(f.ft, "NotHolder");
    });

    it("放棄未領取的中籤：退款，席次配給第一位候補", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      await f.ft.connect(winners[0].signer).leaveQueue(ev.eventId, 0, winners[0].position);
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
      expect(await f.ft.balanceOf(waitlist[0].signer.address)).to.equal(1n);
      await f.assertSolvent([ev.eventId]);
    });

    it("TR-6：指定轉讓給朋友（原價以下、每人每場 1 次、接手者需通行證）", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      const friend = f.fans[12];
      await f.ft.connect(winners[0].signer).offerToFriend(tokenId, friend.address, PRICE / 2n);
      const p = await f.makePass(friend, "did:me:friend", ev.eventId);
      await expect(f.ft.connect(friend).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig, { value: PRICE / 2n }))
        .to.emit(f.ft, "TicketTransferred");
      expect(await f.ft.ownerOf(tokenId)).to.equal(friend.address);
      const royalty = (PRICE / 2n) * 500n / 10000n;
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE / 2n - royalty);

      // 接手者已達上限（每人 1 張）
      const t2 = await f.claimTicket(ev, winners[1]);
      await f.ft.connect(winners[1].signer).offerToFriend(t2, friend.address, PRICE);
      const p2 = await f.makePass(friend, "did:me:friend", ev.eventId);
      await expect(f.ft.connect(friend).acceptFriendOffer(t2, p2.nullifier, p2.expiry, p2.sig, { value: PRICE }))
        .to.be.revertedWithCustomError(f.ft, "LimitReached");
      await f.assertSolvent([ev.eventId]);
    });

    it("TR-6：同一匿名代號每場只能指定轉讓 1 次", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn({ maxPerPerson: 2 });
      const tokenId = await f.claimTicket(ev, winners[0]);
      const a = f.fans[12];
      const pa = await f.makePass(a, "did:me:A", ev.eventId);
      await f.ft.connect(winners[0].signer).offerToFriend(tokenId, a.address, PRICE);
      await f.ft.connect(a).acceptFriendOffer(tokenId, pa.nullifier, pa.expiry, pa.sig, { value: PRICE });
      // A 再轉給 B 可以（A 尚未用過）；但原持有人已用過額度
      const t2 = await f.claimTicket(ev, winners[1]);
      await f.ft.connect(winners[1].signer).offerToFriend(t2, winners[0].signer.address, PRICE);
      const pw = await f.makePass(winners[0].signer, winners[0].did, ev.eventId);
      await f.ft.connect(winners[0].signer).acceptFriendOffer(t2, pw.nullifier, pw.expiry, pw.sig, { value: PRICE });
      await expect(f.ft.connect(winners[0].signer).offerToFriend(t2, a.address, PRICE)).to.be.revertedWithCustomError(f.ft, "LimitReached");
    });
  });

  // ───────────── 入場 CK ─────────────
  describe("入場", function () {
    it("T-15：驗票錢包以正確簽章核銷成功", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
      const tokenId = await f.claimTicket(ev, winners[0]);
      const { window, sig } = await f.checkInSig(winners[0].signer, tokenId);
      await expect(f.ft.connect(f.gate).checkIn(tokenId, window, sig)).to.emit(f.ft, "CheckedIn");
      expect((await f.ft.tickets(tokenId)).used).to.equal(true);
    });

    it("T-16：非驗票錢包核銷失敗", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      const { window, sig } = await f.checkInSig(winners[0].signer, tokenId);
      await expect(f.ft.connect(f.outsider).checkIn(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "NotGate");
    });
  });

  // ───────────── 管理 AD ─────────────
  describe("管理與款項", function () {
    it("T-17：主辦方取消可疑票券，持有人領回票價，事件含原因代碼，席次回到候補", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await expect(f.ft.connect(f.outsider).revokeTicket(tokenId, 2)).to.be.revertedWithCustomError(f.ft, "NotOrganizer");
      const holder = (await f.ft.tickets(tokenId)).holder;
      await expect(f.ft.connect(f.organizer).revokeTicket(tokenId, 2))
        .to.emit(f.ft, "TicketRevoked")
        .withArgs(ev.eventId, tokenId, holder, winners[0].signer.address, 2);
      expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
      expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
      await f.assertSolvent([ev.eventId]);
    });

    it("T-17b：原因代碼寫入事件", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      const rc = await (await f.ft.connect(f.organizer).revokeTicket(tokenId, 7)).wait();
      const log = rc.logs.map((l) => f.ft.interface.parseLog(l)).find((l) => l && l.name === "TicketRevoked");
      expect(log.args.reasonCode).to.equal(7n);
    });

    it("T-18：提領時嘗試重入攻擊失敗，餘額正確", async function () {
      const f = await loadFixture(deployFixture);
      const attacker = await (await ethers.getContractFactory("ReentrancyAttacker")).deploy(f.contract);
      const attackerAddr = await attacker.getAddress();
      // 先讓另一位粉絲也有款項，確認攻擊者拿不走別人的錢
      const ev = await f.createEvent({ supply: 1 });
      await time.increaseTo(ev.params.regStart);
      await f.register(f.fans[0], "did:me:victim", ev.eventId);
      const p = await f.makePass(attackerAddr, "did:me:attacker", ev.eventId);
      await attacker.register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE });
      await f.drawAll(ev);
      const q = await f.ft.getQueue(ev.eventId, 0, 0, 10);
      const pos = q.findIndex((e) => e.wallet === attackerAddr);
      if (pos === 0) {
        // 中籤則放棄中籤，同樣取得退款
        await attacker.leave(ev.eventId, 0);
      } else {
        await attacker.leave(ev.eventId, pos);
      }
      expect(await f.ft.credits(attackerAddr)).to.equal(PRICE);
      await attacker.attack();
      expect(await attacker.reentrySucceeded()).to.equal(false);
      expect(await attacker.reentryAttempts()).to.equal(1n);
      expect(await ethers.provider.getBalance(attackerAddr)).to.equal(PRICE);
      expect(await f.ft.credits(attackerAddr)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });

    it("T-19：一連串操作後，合約餘額 = 所有 credits + 未結算的代管金額", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners, waitlist } = await f.setupDrawn({ supply: 4, nFans: 10 });
      await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
      const t0 = await f.claimTicket(ev, winners[0]);
      const t1 = await f.claimTicket(ev, winners[1]);
      await f.claimTicket(ev, winners[2]);
      await f.assertSolvent([ev.eventId]);
      await f.ft.connect(winners[0].signer).releaseToPool(t0);
      await f.ft.connect(waitlist[1].signer).leaveQueue(ev.eventId, 0, waitlist[1].position);
      await f.ft.connect(winners[3].signer).leaveQueue(ev.eventId, 0, winners[3].position);
      await f.ft.connect(f.organizer).revokeTicket(t1, 1);
      await f.joinQueue(f.fans[14], "did:me:late", ev.eventId);
      await f.assertSolvent([ev.eventId]);
      await f.ft.connect(winners[0].signer).withdraw();
      await f.assertSolvent([ev.eventId]);
      await time.increaseTo(ev.params.startTime);
      await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
      await f.ft.connect(f.organizer).withdraw();
      await f.assertSolvent([ev.eventId]);
      // 結算後：代管只剩仍在候補、未配到票者的預付款
      const q = await f.ft.getQueue(ev.eventId, 0, 0, 100);
      const pending = q.filter((e) => !e.withdrawn && !e.settled).length;
      expect(await f.ft.escrow(ev.eventId)).to.equal(PRICE * BigInt(pending));
    });

    it("主辦方只能在活動開始後結算票款", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      await f.claimTicket(ev, winners[0]);
      await expect(f.ft.connect(f.organizer).settleRevenue(ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.startTime);
      await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
      expect(await f.ft.credits(f.organizer.address)).to.equal(PRICE);
    });

    it("查詢函式：getTickets 與 positionsOf", async function () {
      const f = await loadFixture(deployFixture);
      const { ev, winners } = await f.setupDrawn();
      const tokenId = await f.claimTicket(ev, winners[0]);
      await f.ft.connect(winners[0].signer).offerToFriend(tokenId, f.outsider.address, PRICE);
      const list = await f.ft.getTickets(0, 100);
      expect(list.length).to.equal(1);
      expect(list[0].owner).to.equal(winners[0].signer.address);
      expect(list[0].offerTo).to.equal(f.outsider.address);
      const pos = await f.ft.positionsOf(ev.eventId, 0, winners[1].signer.address);
      expect(pos.map(Number)).to.deep.equal([winners[1].position]);
    });

    it("通行證簽章者可由管理者更換，舊簽章立即失效", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createEvent();
      await time.increaseTo(ev.params.regStart);
      const newSigner = ethers.Wallet.createRandom();
      await expect(f.ft.connect(f.outsider).setPassSigner(newSigner.address)).to.be.reverted;
      await f.ft.connect(f.admin).setPassSigner(newSigner.address);
      await expect(f.register(f.fans[0], "did:me:a", ev.eventId)).to.be.revertedWithCustomError(f.ft, "InvalidPass");
      const p = await f.makePass(f.fans[0], "did:me:a", ev.eventId, { signer: newSigner });
      await f.ft.connect(f.fans[0]).register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE });
    });
  });
});

// C-4、C-5：活動開始後中籤成交，不能再放棄或由主辦方取消票券。
describe('WP-1 抽選成交與取消期限', function () {
  it('C4-a 活動開始前其他人不能代領', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn();
    await expect(f.ft.connect(f.outsider).claim(ev.eventId, winners[0].position)).to.be.revertedWithCustomError(f.ft, 'NotWinner');
    await f.assertSolvent([ev.eventId]);
  });
  it('C4-b 開始後代領，票與志願差額歸中籤者，票款可再次結算', async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createEvent({ zones: [{ price: PRICE, supply: 1 }, { price: PRICE * 2n, supply: 1 }] });
    await time.increaseTo(ev.params.regStart);
    for (let i = 0; i < 2; i++) {
      const p = await f.makePass(f.fans[i], `did:c4:${i}`, ev.eventId);
      await f.ft.connect(f.fans[i]).registerZones(ev.eventId, 1, 0, p.nullifier, p.expiry, p.sig, { value: PRICE * 2n });
    }
    await f.drawAll(ev); const q = await f.ft.getQueue(ev.eventId, 0, 0, 10);
    const cheap = q.findIndex(en => en.assigned === 0n); const costly = 1 - cheap;
    const winner = f.fans.find(s => s.address === q[cheap].wallet);
    await time.increaseTo(ev.params.startTime);
    await f.ft.connect(f.outsider).claim(ev.eventId, costly);
    await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
    await expect(f.ft.connect(f.outsider).claim(ev.eventId, cheap)).to.emit(f.ft, 'TicketClaimed').withArgs(ev.eventId, 2, cheap, q[cheap].nullifier, winner.address);
    expect(await f.ft.ownerOf(2)).to.equal(winner.address);
    expect(await f.ft.credits(winner.address)).to.equal(PRICE);
    expect(await f.ft.credits(f.outsider.address)).to.equal(0n);
    expect(await f.ft.revenue(ev.eventId)).to.equal(PRICE);
    await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
    expect(await f.ft.credits(f.organizer.address)).to.equal(PRICE * 3n);
    await f.assertSolvent([ev.eventId]);
  });
  it('C4-c F-03 開始後未領中籤者不能放棄退款', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn();
    await time.increaseTo(ev.params.startTime);
    await expect(f.ft.connect(winners[0].signer).leaveQueue(ev.eventId, 0, winners[0].position)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(0n);
    await f.assertSolvent([ev.eventId]);
  });
  it('C4-d 開始後未中籤候補仍可全額退款', async function () {
    const f = await loadFixture(deployFixture); const { ev, waitlist } = await f.setupDrawn();
    await time.increaseTo(ev.params.startTime);
    await f.ft.connect(waitlist[0].signer).leaveQueue(ev.eventId, 0, waitlist[0].position);
    expect(await f.ft.credits(waitlist[0].signer.address)).to.equal(PRICE);
    await f.assertSolvent([ev.eventId]);
  });
  it('C4-e 中籤者先受讓至上限，開始後不能領但可全額退款', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]); const w = winners[1];
    await f.ft.connect(winners[0].signer).offerToFriend(tokenId, w.signer.address, 0);
    const p = await f.makePass(w.signer, w.did, ev.eventId);
    await f.ft.connect(w.signer).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig);
    await time.increaseTo(ev.params.startTime);
    await expect(f.ft.connect(f.outsider).claim(ev.eventId, w.position)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await f.ft.connect(w.signer).leaveQueue(ev.eventId, 0, w.position);
    expect(await f.ft.credits(w.signer.address)).to.equal(PRICE);
    await f.assertSolvent([ev.eventId]);
  });
  it('C4-f 開始前放棄中籤仍全額退款，名額進候補池', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn({ supply: 1, nFans: 1 });
    await f.ft.connect(winners[0].signer).leaveQueue(ev.eventId, 0, winners[0].position);
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
    expect(await f.ft.poolPending(ev.eventId, 0)).to.equal(1n);
    expect((await f.ft.tickets(1)).holder).to.equal(ethers.ZeroHash);
    await f.assertSolvent([ev.eventId]);
  });
  it('C-5 F-04 開始前可取消，開始後即使尚未結算票款也禁止取消', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn({ supply: 2, nFans: 2 });
    const a = await f.claimTicket(ev, winners[0]); const b = await f.claimTicket(ev, winners[1]);
    await expect(f.ft.connect(f.organizer).revokeTicket(a, 1)).to.emit(f.ft, 'TicketRevoked');
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
    await time.increaseTo(ev.params.startTime);
    await expect(f.ft.connect(f.organizer).revokeTicket(b, 1)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
    await expect(f.ft.connect(f.organizer).revokeTicket(b, 1)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.assertSolvent([ev.eventId]);
  });
  it('F-05 C-6 零元受讓被取消仍退原價給現任持有人', async function () {
    const f = await loadFixture(deployFixture); const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]); const friend = f.fans[10];
    await f.ft.connect(winners[0].signer).offerToFriend(tokenId, friend.address, 0);
    const p = await f.makePass(friend, 'did:me:friend', ev.eventId);
    await f.ft.connect(friend).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig);
    await f.ft.connect(f.organizer).revokeTicket(tokenId, 2);
    expect(await f.ft.credits(friend.address)).to.equal(PRICE);
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(0n);
    await f.assertSolvent([ev.eventId]);
  });
});
