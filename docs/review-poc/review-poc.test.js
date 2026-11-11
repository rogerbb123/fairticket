// 2026-11-11 審查的概念驗證：每個 it 描述的是「目前合約的實際行為」（通過＝問題存在）。
// 執行：cd contracts && npx hardhat test ../docs/review-poc/review-poc.test.js
// 修好之後這裡的測試會失敗；屆時把對應的案例改寫成回歸測試搬進 contracts/test/，再刪掉這個檔案。
const { createRequire } = require("module");
const path = require("path");
const req = createRequire(path.join(__dirname, "..", "..", "contracts", "test", "helpers.js"));
const { expect } = req("chai");
const { loadFixture, time } = req("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = req("./helpers");

async function toBatch(ev, n) {
  const t = Number(ev.params.regStart) + n * ev.params.batchSecs + 1;
  if (t > (await time.latest())) await time.increaseTo(t);
}
const ticketsOf = async (ft, w) => (await ft.getTickets(1, 1000)).filter((t) => t.owner === w);

describe("review PoC", function () {
  it("F-01 轉手漏斗：限購 1、轉讓 0 次，仍可靠「釋出→自己買回」取得轉讓次數，並連續把票轉給指定對象", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createBatch({ maxPerPerson: 1, transferLimit: 0, royaltyBps: 0 });
    const A = f.fans[0];
    const holder = (await f.makePass(A, "did:a", ev.eventId)).nullifier;
    await toBatch(ev, 0);
    await f.order(A, "did:a", ev.eventId, 2, 1);
    await toBatch(ev, 1);
    await f.settleAll(ev.eventId);
    expect(await f.ft.transfersLeft(ev.eventId, holder)).to.equal(0n);
    let sold = 0;
    for (let round = 0; round < 3; round++) {
      // 釋出 → 自己再下單買回（拿到自己釋出的那張，royalty 0 時完全沒成本）
      const [t] = await ticketsOf(f.ft, A.address);
      await f.ft.connect(A).releaseToPool(t.tokenId);
      await f.order(A, "did:a", ev.eventId, 2, 1);
      await toBatch(ev, 2 + round * 2);
      await f.settleAll(ev.eventId);
      expect(Number(await f.ft.transfersLeft(ev.eventId, holder))).to.be.greaterThan(0);
      // 指定轉讓給買家（鏈上原價以下，鏈下另外收錢）
      const buyer = f.fans[1 + round];
      const [t2] = await ticketsOf(f.ft, A.address);
      await f.ft.connect(A).offerToFriend(t2.tokenId, buyer.address, 0);
      const p = await f.makePass(buyer, `did:buyer${round}`, ev.eventId);
      await f.ft.connect(buyer).acceptFriendOffer(t2.tokenId, p.nullifier, p.expiry, p.sig);
      sold++;
      // 再買一張，準備下一輪
      await f.order(A, "did:a", ev.eventId, 2, 1);
      await toBatch(ev, 3 + round * 2);
      await f.settleAll(ev.eventId);
    }
    expect(sold).to.equal(3);
    expect(Number(await f.ft.bought(ev.eventId, holder))).to.be.greaterThan(1); // 累計購買張數不受「限購 1」限制
  });

  it("F-02 釋出後卡死：搶購票區沒賣完就停售，釋出的票沒有人買得到，賣家票沒了錢也拿不回", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createBatch();
    const A = f.fans[0];
    await toBatch(ev, 0);
    await f.order(A, "did:a", ev.eventId, 2, 1);
    await toBatch(ev, 1);
    await f.settleAll(ev.eventId);
    await time.increaseTo(Number(ev.params.regEnd) + 1); // 已停售，活動還沒開始
    const [t] = await ticketsOf(f.ft, A.address);
    await f.ft.connect(A).releaseToPool(t.tokenId);
    expect((await ticketsOf(f.ft, A.address)).length).to.equal(0);
    expect(await f.ft.credits(A.address)).to.equal(0n);
    await expect(f.joinQueue(f.fans[1], "did:b", ev.eventId, PRICE, 2)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    await expect(f.order(f.fans[1], "did:b", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    expect(await f.ft.poolPending(ev.eventId, 2)).to.equal(1n);
  });

  it("F-03 中籤不領票沒有期限：活動開始後仍可放棄並全額退款，名額作廢", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    await time.increaseTo(Number(ev.params.startTime) + 10);
    await expect(f.ft.connect(winners[0].signer).leaveQueue(ev.eventId, 0, winners[0].position)).to.emit(f.ft, "Refunded");
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
  });

  it("F-04 活動開始後主辦方仍可取消票券", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]);
    await time.increaseTo(Number(ev.params.startTime) + 10);
    await expect(f.ft.connect(f.organizer).revokeTicket(tokenId, 1)).to.emit(f.ft, "TicketRevoked");
  });

  it("F-05 0 元受讓的票被取消或退票時，退款給現任持有人（不是當初付款的人）", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]);
    const friend = f.fans[10];
    await f.ft.connect(winners[0].signer).offerToFriend(tokenId, friend.address, 0);
    const p = await f.makePass(friend, "did:me:friend", ev.eventId);
    await f.ft.connect(friend).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig);
    await f.ft.connect(f.organizer).revokeTicket(tokenId, 2);
    expect(await f.ft.credits(friend.address)).to.equal(PRICE);
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(0n);
  });
});
