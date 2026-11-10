const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture } = require("./helpers");
const { entryKeyHash, signEntryKeyAuth, signCheckIn, windowOf, MAX_ENTRY_KEY_TTL } = require("../lib/signing");

// CK-1 改良：持票人授權手機入場金鑰，由金鑰每 30 秒簽入場碼（checkInDelegated）
describe("入場金鑰授權（checkInDelegated）", function () {
  async function setup() {
    const f = await loadFixture(deployFixture);
    const { ev, winners } = await f.setupDrawn();
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const tokenId = await f.claimTicket(ev, winners[0]);
    const holder = winners[0].signer;
    const key = ethers.Wallet.createRandom();
    const now = await time.latest();
    const base = { tokenId, chainId: f.chainId, contract: f.contract };
    async function code({ signer = holder, entryKey = key, validUntil = now + 600, keySigner = entryKey, at } = {}) {
      const window = windowOf(at ?? (await time.latest()));
      const auth = await signEntryKeyAuth(signer, { ...base, entryKey: entryKey.address, validUntil });
      const sig = await signCheckIn(keySigner, { ...base, window });
      return [tokenId, window, entryKey.address, validUntil, auth, sig];
    }
    return { f, ev, winners, tokenId, holder, key, now, code };
  }

  it("授權雜湊格式與 contracts/lib/signing.js 一致", async function () {
    const { f, tokenId, key, now } = await setup();
    expect(await f.ft.entryKeyHash(tokenId, key.address, now + 100)).to.equal(
      entryKeyHash({ tokenId, entryKey: key.address, validUntil: now + 100, chainId: f.chainId, contract: f.contract })
    );
    expect(await f.ft.MAX_ENTRY_KEY_TTL()).to.equal(BigInt(MAX_ENTRY_KEY_TTL));
  });

  it("持票人授權一次，金鑰簽的入場碼可以核銷；同一張票不能再用", async function () {
    const { f, tokenId, code } = await setup();
    const args = await code();
    await expect(f.ft.connect(f.gate).checkInDelegated(...args)).to.emit(f.ft, "CheckedIn");
    expect((await f.ft.tickets(tokenId)).used).to.equal(true);
    await expect(f.ft.connect(f.gate).checkInDelegated(...(await code()))).to.be.revertedWithCustomError(f.ft, "TicketUsed");
  });

  it("同一份授權在 15 分鐘內可以產生很多次入場碼（不必每 30 秒找錢包簽章）", async function () {
    const { f, code, now } = await setup();
    await time.increase(5 * 60);
    const args = await code({ validUntil: now + 14 * 60 });
    await expect(f.ft.connect(f.gate).checkInDelegated(...args)).to.emit(f.ft, "CheckedIn");
  });

  it("非持有人簽的授權 → BadCheckIn", async function () {
    const { f, winners, code } = await setup();
    await expect(f.ft.connect(f.gate).checkInDelegated(...(await code({ signer: winners[1].signer })))).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("入場碼不是被授權的金鑰簽的 → BadCheckIn", async function () {
    const { f, code } = await setup();
    const other = ethers.Wallet.createRandom();
    await expect(f.ft.connect(f.gate).checkInDelegated(...(await code({ keySigner: other })))).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("授權過期、或期限超過 15 分鐘（不能事先把入場資格授權給別人） → BadCheckIn", async function () {
    const { f, code, now } = await setup();
    const expired = await code({ validUntil: now + 60 });
    await time.increase(120);
    await expect(f.ft.connect(f.gate).checkInDelegated(...expired)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    const tooLong = await code({ validUntil: (await time.latest()) + MAX_ENTRY_KEY_TTL + 600 });
    await expect(f.ft.connect(f.gate).checkInDelegated(...tooLong)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("截圖 90 秒後再用 → BadCheckIn（時間窗規則與一般入場碼相同）", async function () {
    const { f, code } = await setup();
    const args = await code();
    await time.increase(90);
    await expect(f.ft.connect(f.gate).checkInDelegated(...args)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("票釋出後由候補第一位接手：原持有人的舊授權失效，新持有人要自己授權", async function () {
    const f = await loadFixture(deployFixture);
    const { ev, winners, waitlist } = await f.setupDrawn();
    await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
    const tokenId = await f.claimTicket(ev, winners[0]);
    const base = { tokenId, chainId: f.chainId, contract: f.contract };
    const key = ethers.Wallet.createRandom();
    const validUntil = (await time.latest()) + 600;
    const auth = await signEntryKeyAuth(winners[0].signer, { ...base, entryKey: key.address, validUntil });

    await f.ft.connect(winners[0].signer).releaseToPool(tokenId);
    expect(await f.ft.ownerOf(tokenId)).to.equal(waitlist[0].signer.address);

    const window = windowOf(await time.latest());
    const sig = await signCheckIn(key, { ...base, window });
    await expect(f.ft.connect(f.gate).checkInDelegated(tokenId, window, key.address, validUntil, auth, sig))
      .to.be.revertedWithCustomError(f.ft, "BadCheckIn");

    const auth2 = await signEntryKeyAuth(waitlist[0].signer, { ...base, entryKey: key.address, validUntil });
    await expect(f.ft.connect(f.gate).checkInDelegated(tokenId, window, key.address, validUntil, auth2, sig)).to.emit(f.ft, "CheckedIn");
  });

  it("壞掉的簽章 → BadCheckIn（不是 OpenZeppelin 的內部錯誤）", async function () {
    const { f, code } = await setup();
    const args = await code();
    args[4] = "0x" + "00".repeat(65);
    await expect(f.ft.connect(f.gate).checkInDelegated(...args)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
    const args2 = await code();
    args2[5] = "0x1234";
    await expect(f.ft.connect(f.gate).checkInDelegated(...args2)).to.be.revertedWithCustomError(f.ft, "BadCheckIn");
  });

  it("不是驗票人員 → NotGate", async function () {
    const { f, code } = await setup();
    await expect(f.ft.connect(f.outsider).checkInDelegated(...(await code()))).to.be.revertedWithCustomError(f.ft, "NotGate");
  });
});
