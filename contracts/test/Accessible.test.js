const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = require("./helpers");

// 無障礙席：需要無障礙資格通行證、每人最多本人＋1 位陪同、陪同票不受「一人一張入場」限制、不能指定轉讓
describe("無障礙席與陪同票", function () {
  async function setup(f) {
    const ev = await f.createBatch({
      zones: [{ price: PRICE, supply: 10 }, { price: PRICE, supply: 4, accessible: true }],
      maxPerPerson: 4, onePerHolder: true,
    });
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    await time.increaseTo(Number(ev.params.regStart) + 1);
    return ev;
  }
  const settle = async (f, ev) => {
    await time.increase(ev.params.batchSecs + 1);
    await f.settleAll(ev.eventId);
  };
  const mine = async (f, w) => (await f.ft.getTickets(1, 100)).filter((t) => t.owner === w.address);

  it("抽選活動不能設無障礙席", async function () {
    const f = await loadFixture(deployFixture);
    await expect(f.createEvent({ zones: [{ price: PRICE, supply: 3, accessible: true }] })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
  });

  it("沒有無障礙資格通行證不能買無障礙席；一般通行證也不能拿來買", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await setup(f);
    await expect(f.order(f.fans[0], "did:a", ev.eventId, 1, 1)).to.be.revertedWithCustomError(f.ft, "InvalidPass");
    // 反過來：無障礙通行證也不能買一般票區（格式不同，防止混用）
    await expect(f.order(f.fans[0], "did:a", ev.eventId, 0, 1, { access: true })).to.be.revertedWithCustomError(f.ft, "InvalidPass");
    await f.order(f.fans[0], "did:a", ev.eventId, 1, 1, { access: true });
  });

  it("每筆最多 2 張（本人＋陪同）；第 2 張是陪同票，可以和本人一起入場", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await setup(f);
    await expect(f.order(f.fans[0], "did:a", ev.eventId, 1, 3, { access: true })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    await f.order(f.fans[0], "did:a", ev.eventId, 1, 2, { access: true });
    await settle(f, ev);
    const [me, companion] = await mine(f, f.fans[0]);
    expect(me.companion).to.equal(false);
    expect(companion.companion).to.equal(true);
    let c = await f.checkInSig(f.fans[0], me.tokenId);
    await f.ft.connect(f.gate).checkIn(me.tokenId, c.window, c.sig);
    c = await f.checkInSig(f.fans[0], companion.tokenId);
    await expect(f.ft.connect(f.gate).checkIn(companion.tokenId, c.window, c.sig)).to.emit(f.ft, "CheckedIn"); // 一人一張入場不擋陪同票
  });

  it("無障礙席不能指定轉讓；釋出後只配給有資格的候補者，陪同標記清除", async function () {
    const f = await loadFixture(deployFixture);
    const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 2, accessible: true }], maxPerPerson: 2 });
    await time.increaseTo(Number(ev.params.regStart) + 1);
    await f.order(f.fans[0], "did:a", ev.eventId, 0, 2, { access: true });
    await settle(f, ev);
    const [, companion] = await mine(f, f.fans[0]);
    await expect(f.ft.connect(f.fans[0]).offerToFriend(companion.tokenId, f.fans[1].address, 0)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    // 售完 → 候補也要無障礙資格
    await expect(f.joinQueue(f.fans[1], "did:b", ev.eventId, PRICE, 0)).to.be.revertedWithCustomError(f.ft, "InvalidPass");
    const p = await f.makePass(f.fans[1], "did:b", ev.eventId, { access: true });
    await f.ft.connect(f.fans[1]).joinQueue(ev.eventId, 0, p.nullifier, p.expiry, p.sig, { value: PRICE });
    await f.ft.connect(f.fans[0]).releaseToPool(companion.tokenId);
    expect(await f.ft.ownerOf(companion.tokenId)).to.equal(f.fans[1].address);
    expect((await f.ft.tickets(companion.tokenId)).companion).to.equal(false);
    await f.assertSolvent([ev.eventId]);
  });
});
