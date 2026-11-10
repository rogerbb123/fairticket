const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = require("./helpers");
const { KIND, makeAction, signAction } = require("../lib/relay");

// 手續費代付：粉絲簽 EIP-712、平台送交易；以簽章者身分執行，款項記給簽章者
describe("手續費代付（FairTicketRelay.execute）", function () {
  async function withTicket(f) {
    const { ev, winners, waitlist } = await f.setupDrawn({ supply: 2, nFans: 4 });
    return { ev, winners, waitlist };
  }
  const deadline = async () => (await time.latest()) + 600;
  async function relayed(f, signer, kind, params) {
    const nonce = await f.ft.sigNonces(signer.address);
    const action = makeAction(kind, { ...params, nonce, deadline: params.deadline ?? (await deadline()) });
    const sig = await signAction(signer, { chainId: f.chainId, contract: f.contract }, action);
    return { action, sig, send: () => f.ft.connect(f.outsider).execute(action, sig) };
  }

  it("代付領票：粉絲沒付手續費，票在粉絲錢包，事件記錄簽章者與代付者", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await withTicket(f);
    const w = winners[0];
    const before = await ethers.provider.getBalance(w.signer.address);
    const r = await relayed(f, w.signer, KIND.claim, { a: ev.eventId, b: w.position });
    await expect(r.send()).to.emit(f.ft, "ActionRelayed").withArgs(w.signer.address, KIND.claim, 0, f.outsider.address);
    expect(await ethers.provider.getBalance(w.signer.address)).to.equal(before); // 粉絲一毛手續費都沒付
    const tickets = (await f.ft.getTickets(1, 10)).filter((t) => t.owner === w.signer.address);
    expect(tickets).to.have.length(1);
  });

  it("同一份簽章不能重送；流水號不對、過期、被竄改都失敗", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await withTicket(f);
    const w = winners[0];
    const r = await relayed(f, w.signer, KIND.claim, { a: ev.eventId, b: w.position });
    await r.send();
    await expect(r.send()).to.be.revertedWithCustomError(f.ft, "BadSignature"); // 重送
    const expired = await relayed(f, winners[1].signer, KIND.claim, { a: ev.eventId, b: winners[1].position, deadline: (await time.latest()) - 1 });
    await expect(expired.send()).to.be.revertedWithCustomError(f.ft, "BadSignature");
    // 竄改：把位置改成別人的 → 回推出的簽章者不同，不是該位置的中籤者
    const good = await relayed(f, winners[1].signer, KIND.claim, { a: ev.eventId, b: winners[1].position });
    const tampered = { ...good.action, b: BigInt(w.position) };
    await expect(f.ft.connect(f.outsider).execute(tampered, good.sig)).to.be.reverted;
    await good.send(); // 原本的仍然有效
  });

  it("代付釋出、提出轉讓、取消轉讓：以簽章者身分執行，非持有人簽的會失敗", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners, waitlist } = await withTicket(f);
    const tokenId = await f.claimTicket(ev, winners[0]);
    const other = await relayed(f, winners[1].signer, KIND.release, { a: tokenId });
    await expect(other.send()).to.be.revertedWithCustomError(f.ft, "NotHolder");
    await (await relayed(f, winners[0].signer, KIND.offer, { a: tokenId, to: f.fans[9].address, c: PRICE / 2n })).send();
    expect((await f.ft.friendOffers(tokenId)).to).to.equal(f.fans[9].address);
    await (await relayed(f, winners[0].signer, KIND.cancelOffer, { a: tokenId })).send();
    expect((await f.ft.friendOffers(tokenId)).to).to.equal(ethers.ZeroAddress);
    await (await relayed(f, winners[0].signer, KIND.release, { a: tokenId })).send();
    expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
  });

  it("代付提領：款項一定進簽章者的錢包，不會進代付者的錢包", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, waitlist } = await withTicket(f);
    await (await relayed(f, waitlist[0].signer, KIND.leaveQueue, { a: ev.eventId, b: 0, c: waitlist[0].position })).send();
    expect(await f.ft.credits(waitlist[0].signer.address)).to.equal(PRICE);
    const before = await ethers.provider.getBalance(waitlist[0].signer.address);
    const relayerBefore = await ethers.provider.getBalance(f.outsider.address);
    await (await relayed(f, waitlist[0].signer, KIND.withdraw, {})).send();
    expect(await ethers.provider.getBalance(waitlist[0].signer.address)).to.equal(before + PRICE);
    expect(await ethers.provider.getBalance(f.outsider.address)).to.be.lt(relayerBefore); // 代付者只付手續費
    await f.assertSolvent([ev.eventId]);
  });

  it("代付退票", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await withTicket(f);
    const tokenId = await f.claimTicket(ev, winners[0]);
    await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, (await time.latest()) + 3600, 0, 2);
    await (await relayed(f, winners[0].signer, KIND.returnTicket, { a: tokenId })).send();
    expect(await f.ft.credits(winners[0].signer.address)).to.equal(PRICE);
  });

  it("直接呼叫代付模組（不經主合約）失敗；不支援的操作種類失敗", async function () {
    const f = await loadFixture(deployFixture);
    const { winners } = await withTicket(f);
    const relayModule = await ethers.getContractAt("FairTicketRelay", await f.sales.relay());
    const r = await relayed(f, winners[0].signer, KIND.withdraw, {});
    await expect(relayModule.connect(f.outsider).execute(r.action, r.sig)).to.be.revertedWithCustomError(relayModule, "WrongStatus");
    const bad = await relayed(f, winners[0].signer, 9, {});
    await expect(bad.send()).to.be.revertedWithCustomError(f.ft, "InvalidParams");
  });
});
