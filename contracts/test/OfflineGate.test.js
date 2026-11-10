const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture } = require("./helpers");
const { signEntryKeyAuth, signCheckIn, windowOf } = require("../lib/signing");

// CK-5 驗票離線模式：離線時本機驗簽放行，恢復連線後補送（checkInLate／checkInLateDelegated）
describe("驗票離線模式（CK-5）", function () {
  async function setup() {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const tokenId = await f.claimTicket(ev, winners[0]);
    return { f, ev, winners, tokenId, holder: winners[0].signer };
  }

  it("離線 2 小時後補送 → 可以核銷；一般 checkIn 則已過期", async function () {
    const { f, tokenId, holder } = await setup();
    const { window, sig } = await f.checkInSig(holder, tokenId);
    await time.increase(2 * 3600);
    await expect(f.ft.connect(f.gate).checkIn(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    await expect(f.ft.connect(f.gate).checkInLate(tokenId, window, sig)).to.emit(f.ft, "CheckedIn");
    expect((await f.ft.tickets(tokenId)).used).to.equal(true);
  });

  it("超過 6 小時才補送 → BadCheckIn", async function () {
    const { f, tokenId, holder } = await setup();
    const { window, sig } = await f.checkInSig(holder, tokenId);
    await time.increase(6 * 3600 + 120);
    await expect(f.ft.connect(f.gate).checkInLate(tokenId, window, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("未來的時間窗、非持有人簽章、非驗票人員 → 一律拒絕", async function () {
    const { f, winners, tokenId, holder } = await setup();
    const future = windowOf((await time.latest()) + 600);
    const sigFuture = await signCheckIn(holder, { tokenId, window: future, chainId: f.chainId, contract: f.contract });
    await expect(f.ft.connect(f.gate).checkInLate(tokenId, future, sigFuture)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    const other = await f.checkInSig(winners[1].signer, tokenId);
    await expect(f.ft.connect(f.gate).checkInLate(tokenId, other.window, other.sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    const ok = await f.checkInSig(holder, tokenId);
    await expect(f.ft.connect(f.outsider).checkInLate(tokenId, ok.window, ok.sig)).to.be.revertedWithCustomError(f.ft, "NotGate");
  });

  it("兩個離線入口各放行一次 → 補送時第二筆 TicketUsed（後台可據此警示重複入場）", async function () {
    const { f, ev, tokenId, holder } = await setup();
    const gate2 = f.fans[15];
    await f.ft.connect(f.organizer).setGate(ev.eventId, gate2.address, true);
    const a = await f.checkInSig(holder, tokenId);
    await time.increase(40);
    const b = await f.checkInSig(holder, tokenId);
    await time.increase(3600);
    await f.ft.connect(f.gate).checkInLate(tokenId, a.window, a.sig);
    await expect(f.ft.connect(gate2).checkInLate(tokenId, b.window, b.sig)).to.be.revertedWithCustomError(f.ft, "TicketUsed");
  });

  it("FT2 入場碼離線補送：授權在掃描當時有效即可，即使補送時授權已過期", async function () {
    const { f, tokenId, holder } = await setup();
    const key = ethers.Wallet.createRandom();
    const base = { tokenId, chainId: f.chainId, contract: f.contract };
    const now = await time.latest();
    const validUntil = now + 600; // 授權 10 分鐘
    const auth = await signEntryKeyAuth(holder, { ...base, entryKey: key.address, validUntil });
    const window = windowOf(now);
    const sig = await signCheckIn(key, { ...base, window });
    await time.increase(3600); // 1 小時後才恢復連線，授權已過期
    await expect(f.ft.connect(f.gate).checkInDelegated(tokenId, window, key.address, validUntil, auth, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    await expect(f.ft.connect(f.gate).checkInLateDelegated(tokenId, window, key.address, validUntil, auth, sig)).to.emit(f.ft, "CheckedIn");
  });

  it("FT2 離線補送：掃描當時授權就已過期 → BadCheckIn", async function () {
    const { f, tokenId, holder } = await setup();
    const key = ethers.Wallet.createRandom();
    const base = { tokenId, chainId: f.chainId, contract: f.contract };
    const now = await time.latest();
    const validUntil = now + 60;
    const auth = await signEntryKeyAuth(holder, { ...base, entryKey: key.address, validUntil });
    await time.increase(300);
    const window = windowOf(await time.latest());
    const sig = await signCheckIn(key, { ...base, window });
    await expect(f.ft.connect(f.gate).checkInLateDelegated(tokenId, window, key.address, validUntil, auth, sig)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });
});
