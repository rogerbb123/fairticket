const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = require("./helpers");

// 規格書 17.2：10 種攻擊手法必須全部被擋下
describe("紅隊攻擊測試（規格書 17.2）", function () {
  async function registering() {
    const f = await loadFixture(deployFixture);
    const ev = await f.createEvent();
    await time.increaseTo(ev.params.regStart);
    return { f, ev };
  }

  it("R-01：同一個 ME ID 換 5 個錢包各登記一次 → 只有第一次成功", async function () {
    const { f, ev } = await registering();
    const did = "did:me:scalper";
    await f.register(f.fans[0], did, ev.eventId);
    for (let i = 1; i < 5; i++) {
      await expect(f.register(f.fans[i], did, ev.eventId)).to.be.revertedWithCustomError(f.ft, "AlreadyJoined");
    }
    expect(await f.ft.queueLength(ev.eventId, 0)).to.equal(1n);
  });

  it("R-02：拿別人的通行證來登記 → InvalidPass", async function () {
    const { f, ev } = await registering();
    const p = await f.makePass(f.fans[0], "did:me:victim", ev.eventId);
    await expect(
      f.ft.connect(f.fans[1]).register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE })
    ).to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("R-03：使用 11 分鐘前的通行證 → InvalidPass", async function () {
    const { f, ev } = await registering();
    const p = await f.makePass(f.fans[0], "did:me:a", ev.eventId, { expiry: (await time.latest()) + 600 });
    await time.increase(11 * 60);
    await expect(
      f.ft.connect(f.fans[0]).register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE })
    ).to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("R-03b：有效期超過 10 分鐘的通行證也被拒（防止簽發長效通行證）", async function () {
    const { f, ev } = await registering();
    const p = await f.makePass(f.fans[0], "did:me:a", ev.eventId, { expiry: (await time.latest()) + 3600 });
    await expect(
      f.ft.connect(f.fans[0]).register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE })
    ).to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("R-04：把 A 活動的通行證用在 B 活動 → InvalidPass", async function () {
    const { f, ev } = await registering();
    const evB = await f.createEvent();
    await time.increaseTo(evB.params.regStart);
    const pA = await f.makePass(f.fans[0], "did:me:a", ev.eventId);
    await expect(
      f.ft.connect(f.fans[0]).register(evB.eventId, pA.nullifier, pA.expiry, pA.sig, { value: PRICE })
    ).to.be.revertedWithCustomError(f.ft, "InvalidPass");
    // 換鏈使用也失敗
    const pOther = await f.makePass(f.fans[0], "did:me:a", ev.eventId, { chain: 1n });
    await expect(
      f.ft.connect(f.fans[0]).register(ev.eventId, pOther.nullifier, pOther.expiry, pOther.sig, { value: PRICE })
    ).to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("拒絕綁定其他合約地址的 Pass，即使簽章者相同", async function () {
    const { f, ev } = await registering();
    const fan = f.fans[0];
    const p = await f.makePass(fan, "did:me:a", ev.eventId, { passContract: f.outsider.address });
    await expect(f.ft.connect(fan).register(ev.eventId, p.nullifier, p.expiry, p.sig, { value: PRICE }))
      .to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("拒絕無效簽章格式", async function () {
    const { f, ev } = await registering();
    const fan = f.fans[0];
    const p = await f.makePass(fan, "did:me:a", ev.eventId);
    await expect(f.ft.connect(fan).register(ev.eventId, p.nullifier, p.expiry, "0x1234", { value: PRICE }))
      .to.be.revertedWithCustomError(f.ft, "InvalidPass");
  });

  it("R-05：用 transferFrom / safeTransferFrom / approve 直接把票轉給買家 → TransferDisabled", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]);
    const s = f.ft.connect(winners[0].signer);
    const buyer = f.outsider.address;
    const from = winners[0].signer.address;
    await expect(s.transferFrom(from, buyer, tokenId)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    await expect(s["safeTransferFrom(address,address,uint256)"](from, buyer, tokenId)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    await expect(s["safeTransferFrom(address,address,uint256,bytes)"](from, buyer, tokenId, "0x")).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    await expect(s.approve(buyer, tokenId)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    await expect(s.setApprovalForAll(buyer, true)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
    expect(await f.ft.ownerOf(tokenId)).to.equal(from);
  });

  it("R-06：以 1.5 倍原價指定轉讓 → PriceAboveFace", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    const tokenId = await f.claimTicket(ev, winners[0]);
    await expect(
      f.ft.connect(winners[0].signer).offerToFriend(tokenId, f.outsider.address, (PRICE * 3n) / 2n)
    ).to.be.revertedWithCustomError(f.ft, "PriceAboveFace");
  });

  async function drawnWithGate() {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const tokenId = await f.claimTicket(ev, winners[0]);
    return { f, ev, winners, tokenId };
  }

  it("R-07：拿 90 秒前的入場碼截圖入場 → BadCheckIn", async function () {
    const { f, winners, tokenId } = await drawnWithGate();
    const { window, sig } = await f.checkInSig(winners[0].signer, tokenId);
    await time.increase(90);
    await expect(f.ft.connect(f.gate).checkIn(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("R-08：非持有人用自己的錢包簽入場碼 → BadCheckIn", async function () {
    const { f, winners, tokenId } = await drawnWithGate();
    const { window, sig } = await f.checkInSig(winners[1].signer, tokenId);
    await expect(f.ft.connect(f.gate).checkIn(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("R-09：同一張票在兩個入口各掃一次 → 第二次 TicketUsed", async function () {
    const { f, ev, winners, tokenId } = await drawnWithGate();
    const gate2 = f.fans[15];
    await f.ft.connect(f.organizer).setGate(ev.eventId, gate2.address, true);
    const { window, sig } = await f.checkInSig(winners[0].signer, tokenId);
    await f.ft.connect(f.gate).checkIn(tokenId, window, sig);
    await expect(f.ft.connect(gate2).checkIn(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "TicketUsed");
  });

  it("R-10：主辦方看到登記名單後換一個種子 → SeedMismatch", async function () {
    const { f, ev } = await registering();
    for (let i = 0; i < 5; i++) await f.register(f.fans[i], `did:me:${i}`, ev.eventId);
    await time.increaseTo(ev.params.regEnd);
    await f.ft.closeRegistration(ev.eventId);
    await ethers.provider.send("hardhat_mine", ["0x6"]);
    const favoured = ethers.id("organizer-picked-seed");
    await expect(f.ft.connect(f.organizer).revealSeed(ev.eventId, favoured)).to.be.revertedWithCustomError(f.ft, "SeedMismatch");
  });
});

it('R-12 C-1 F-01 限購 1、轉讓 0：釋出後不能買回累積轉讓次數', async function () {
  const { batch, buy, holder, did } = require('./wp1-helpers');
  const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 1, transferLimit: 0, royaltyBps: 0 });
  const [t] = await buy(f, ev, 0); await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
  await expect(f.order(f.fans[0], did(0), ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
  await f.ft.connect(f.fans[0]).reclaimFromPool(t.tokenId, 0);
  expect(await f.ft.transfersLeft(ev.eventId, await holder(f, ev, 0))).to.equal(0n);
  await expect(f.ft.connect(f.fans[0]).offerToFriend(t.tokenId, f.fans[1].address, 0)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
  await f.assertSolvent([ev.eventId]);
});

// 2026-11-14 紅隊評估（offchain_mules）：找真人當人頭、鏈下收錢、以 0 元指定轉讓交貨，鏈上和「送朋友」一模一樣，AI 分不出來。
// 對策是合約層：主辦方設「不開放轉讓＋每人 1 張」時，票只能釋出回候補池，由系統配給候補的下一位，賣家無法把票交給買家。
it("R-13 TR-7：不開放轉讓＋每人 1 張 → 人頭無法把票交給指定買家，只能釋出給候補的下一位", async function () {
  const f = await loadFixture(deployFixture);
  const { ev, winners, waitlist } = await f.setupDrawn({ supply: 3, nFans: 6, transferLimit: 0, maxPerPerson: 1 });
  const mule = winners[0];
  const buyer = f.outsider;
  const tokenId = await f.claimTicket(ev, mule);
  await expect(f.ft.connect(mule.signer).offerToFriend(tokenId, buyer.address, 0)).to.be.revertedWithCustomError(f.ft, "LimitReached");
  await expect(f.ft.connect(mule.signer).transferFrom(mule.signer.address, buyer.address, tokenId)).to.be.revertedWithCustomError(f.ft, "TransferDisabled");
  // 唯一的出路：釋出到候補池 → 配給候補第一位（不是買家），人頭只拿回原價
  await f.ft.connect(mule.signer).releaseToPool(tokenId);
  await f.ft.matchPool(ev.eventId, 0, 10);
  expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);
  expect(await f.ft.ownerOf(tokenId)).to.not.equal(buyer.address);
});
