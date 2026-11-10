const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = require("./helpers");

// 退票期：主辦方因活動變更（換場地、取消部分演出）或一般政策開放退票，持票人自行退回、款項由合約代管款直接退
describe("退票期（openRefundWindow／returnTicket）", function () {
  async function lotteryWithTicket(f) {
    const { ev, winners, waitlist } = await f.setupDrawn({ supply: 2, nFans: 4 });
    const tokenId = await f.claimTicket(ev, winners[0]);
    return { ev, winners, waitlist, tokenId };
  }

  it("只有主辦方能開放；期限不能晚於活動開始；手續費上限 10%", async function () {
    const f = await loadFixture(deployFixture);
    const { ev } = await lotteryWithTicket(f);
    const until = (await time.latest()) + 3600;
    await expect(f.ft.connect(f.outsider).openRefundWindow(ev.eventId, until, 0, 2)).to.be.revertedWithCustomError(f.ft, "NotOrganizer");
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, ev.params.startTime + 1, 0, 2)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until, 1001, 2)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until, 0, 0)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until, 500, 1)).to.emit(f.ft, "RefundWindowOpened");
  });

  it("一旦開放只能放寬：不能提早結束、不能提高手續費", async function () {
    const f = await loadFixture(deployFixture);
    const { ev } = await lotteryWithTicket(f);
    const until = (await time.latest()) + 3600;
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until, 500, 1);
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until - 100, 500, 1)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await expect(f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until, 800, 1)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, until + 3600, 0, 2); // 活動變更：延長並改為免手續費
    const [info] = await f.ft.getEventInfo(ev.eventId);
    expect(info.refundUntil).to.equal(BigInt(until + 3600));
    expect(info.refundFeeBps).to.equal(0n);
  });

  it("持票人退票：拿回原價扣手續費，票配給候補下一位，手續費留給主辦方", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners, waitlist, tokenId } = await lotteryWithTicket(f);
    await expect(f.ft.connect(winners[0].signer).returnTicket(tokenId)).to.be.revertedWithCustomError(f.ft, "WrongStatus"); // 尚未開放
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, (await time.latest()) + 3600, 1000, 1);
    await expect(f.ft.connect(winners[1].signer).returnTicket(tokenId)).to.be.revertedWithCustomError(f.ft, "NotHolder");
    const revenueBefore = await f.ft.revenue(ev.eventId);
    await expect(f.ft.connect(winners[0].signer).returnTicket(tokenId)).to.emit(f.ft, "TicketReturned").withArgs(ev.eventId, tokenId, (await f.makePass(winners[0].signer, winners[0].did, ev.eventId)).nullifier, winners[0].signer.address, (PRICE * 9n) / 10n, PRICE / 10n);
    expect(await f.ft.credits(winners[0].signer.address)).to.equal((PRICE * 9n) / 10n);
    expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address); // 候補第一位以原價取得
    expect(await f.ft.revenue(ev.eventId)).to.equal(revenueBefore + PRICE / 10n); // 新持票人的票款＋手續費
    await f.assertSolvent([ev.eventId]);
  });

  it("退票後活動取消：退票手續費退回給本人，所有款項都能退完", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners, waitlist, tokenId } = await lotteryWithTicket(f);
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, (await time.latest()) + 3600, 1000, 1);
    await f.ft.connect(winners[0].signer).returnTicket(tokenId); // 扣 10%，票配給候補第一位
    const fee = PRICE / 10n;
    expect(await f.ft.returnFees(ev.eventId, winners[0].signer.address)).to.equal(fee);
    // 活動還沒取消：不能領回手續費
    await expect(f.ft.refundReturnFee(ev.eventId, winners[0].signer.address)).to.be.revertedWithCustomError(f.ft, "WrongStatus");

    await f.ft.connect(f.organizer).cancelEvent(ev.eventId);
    await f.ft.refundCancelledTicket(tokenId); // 候補第一位接手的票：退原價
    await expect(f.ft.connect(f.outsider).refundReturnFee(ev.eventId, winners[0].signer.address))
      .to.emit(f.ft, "Refunded").withArgs(ev.eventId, winners[0].signer.address, fee); // 任何人可代為觸發，款項記給本人
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE); // 9 成退票款＋1 成手續費 = 原價
    expect(await f.ft.credits(waitlist[0].signer.address)).to.equal(PRICE);
    await expect(f.ft.refundReturnFee(ev.eventId, winners[0].signer.address)).to.be.revertedWithCustomError(f.ft, "NothingToWithdraw");
    // 其他中籤但未領票的人、沒中籤的人照常退款後，票款與代管款都歸零
    const q = await f.ft.getQueue(ev.eventId, 0, 0, 100);
    for (let i = 0; i < q.length; i++) if (!q[i].withdrawn && !q[i].settled) await f.ft.refundCancelled(ev.eventId, 0, i);
    expect(await f.ft.revenue(ev.eventId)).to.equal(0n);
    expect(await f.ft.escrow(ev.eventId)).to.equal(0n);
    await f.assertSolvent([ev.eventId]);
  });

  it("修改票價可以指定票區；開賣後不能改", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 3 }, { price: PRICE, supply: 5 }], maxPerPerson: 2 });
    await f.ft.connect(f.organizer).updateEventParams(ev.eventId, 1, PRICE * 2n, 7, 2);
    const zs = await f.ft.getZones(ev.eventId);
    expect(zs[0].price).to.equal(PRICE);
    expect([zs[1].price, zs[1].supply]).to.deep.equal([PRICE * 2n, 7n]);
    await expect(f.ft.connect(f.organizer).updateEventParams(ev.eventId, 2, PRICE, 1, 1)).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await time.increaseTo(Number(ev.params.regStart));
    await expect(f.ft.connect(f.organizer).updateEventParams(ev.eventId, 0, PRICE, 1, 1)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
  });

  it("期限過後、已入場的票都不能退", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners, tokenId } = await lotteryWithTicket(f);
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const t2 = await f.claimTicket(ev, winners[1]);
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, (await time.latest()) + 600, 0, 2);
    const c = await f.checkInSig(winners[1].signer, t2);
    await f.ft.connect(f.gate).checkIn(t2, c.window, c.sig);
    await expect(f.ft.connect(winners[1].signer).returnTicket(t2)).to.be.revertedWithCustomError(f.ft, "TicketUsed");
    await time.increase(601);
    await expect(f.ft.connect(winners[0].signer).returnTicket(tokenId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
  });

  it("搶購活動：退回的票由下一筆成交的訂單取得", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 3 }], maxPerPerson: 2 });
    const toBatch = (n) => time.increaseTo(Number(ev.params.regStart) + n * ev.params.batchSecs + 1);
    await toBatch(0);
    await f.order(f.fans[0], "did:a", ev.eventId, 0, 1);
    await toBatch(1);
    await f.settleAll(ev.eventId);
    const [t] = (await f.ft.getTickets(1, 100)).filter((x) => x.owner === f.fans[0].address);
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, (await time.latest()) + 3600, 0, 2);
    await f.ft.connect(f.fans[0]).returnTicket(t.tokenId);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
    await f.order(f.fans[1], "did:b", ev.eventId, 0, 1);
    await toBatch(2);
    await f.settleAll(ev.eventId);
    expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[1].address);
    const [z] = await f.ft.getZones(ev.eventId);
    expect(z.issued).to.equal(1n); // 沒有多配新座號
    await f.assertSolvent([ev.eventId]);
  });
});
