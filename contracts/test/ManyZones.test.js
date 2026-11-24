// EV-8 大型場館：分批搶購最多 254 區（粉絲自己挑區）、抽選最多 16 區（價位）；一次讀出所有票區的查詢
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE } = require("./helpers");

const BLOCK_GAS = 30_000_000n; // 常見的區塊 gas 上限；建立活動與結算都要遠低於它

describe("大型場館的票區數", function () {
  it("分批搶購 254 區可以建立、下單、結算；255 區建立失敗；建立活動的 gas 在區塊上限一半以內", async function () {
    const f = await loadFixture(deployFixture);
    const zones = Array.from({ length: 254 }, (_, i) => ({ price: PRICE * BigInt(1 + (i % 7)), supply: i === 253 ? 1 : 5 }));
    await expect(f.createBatch({ zones: [...zones, { price: PRICE, supply: 1 }] })).to.be.revertedWithCustomError(f.ft, "InvalidParams");

    const ev = await f.createBatch({ zones });
    const created = (await ethers.provider.getBlock("latest")).gasUsed;
    console.log(`      建立 254 區活動：${created} gas`);
    expect(created).to.be.lessThan(BLOCK_GAS / 2n);
    expect((await f.ft.getEventInfo(ev.eventId))[0].zoneCount).to.equal(254n);

    // 最後一區（編號 253）只有 1 張：第一位買到，第二位加入候補
    await time.increaseTo(ev.params.regStart + 1);
    await f.order(f.fans[0], "did:big:0", ev.eventId, 253, 1);
    await f.order(f.fans[1], "did:big:1", ev.eventId, 0, 2);
    await time.increase(ev.params.batchSecs + 1);
    await f.settleAll(ev.eventId);
    const mine = (await f.ft.getTickets(1, 100)).filter((t) => t.eventId === ev.eventId);
    expect(mine.filter((t) => t.zone === 253n)).to.have.length(1);
    expect(mine.filter((t) => t.zone === 0n)).to.have.length(2);

    await f.joinQueue(f.fans[2], "did:big:2", ev.eventId, zones[253].price, 253);
    const [len, head, pending, left] = await f.ft.zoneQueues(ev.eventId);
    expect(len).to.have.length(254);
    expect(len[253]).to.equal(1n);
    expect(len[0]).to.equal(0n);
    expect(head).to.have.length(254);
    expect(pending[253]).to.equal(0n);
    expect(left).to.have.length(254);
    const [pz, pp] = await f.ft.positionsAll(ev.eventId, f.fans[2].address);
    expect(pz.map(Number)).to.deep.equal([253]);
    expect(pp.map(Number)).to.deep.equal([0]);
    expect((await f.ft.positionsAll(ev.eventId, f.fans[0].address))[0]).to.have.length(0);
  });

  it("抽選最多 16 區（價位）：17 區建立失敗", async function () {
    const f = await loadFixture(deployFixture);
    const z = (n) => Array.from({ length: n }, (_, i) => ({ price: PRICE * BigInt(1 + i), supply: 2 }));
    await expect(f.createEvent({ zones: z(17) })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    const ev = await f.createEvent({ zones: z(16) });
    expect((await f.ft.getEventInfo(ev.eventId))[0].zoneCount).to.equal(16n);
  });
});
