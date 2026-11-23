const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const { deployFixture, PRICE, Status, Mode, OrderState } = require("./helpers");
const { replayBatch } = require("../lib/batch");

/** 進入第 n 批（開賣時間 + n × 批次長度 + 1 秒） */
async function toBatch(ev, n) {
  const t = Number(ev.params.regStart) + n * ev.params.batchSecs + 1;
  if (t > (await time.latest())) await time.increaseTo(t);
}

function parse(ft, rc, name) {
  return rc.logs.map((l) => { try { return ft.interface.parseLog(l); } catch { return null; } }).filter((l) => l && l.name === name);
}

async function ticketsOf(ft, wallet) {
  const all = await ft.getTickets(1, 1000);
  return all.filter((t) => t.owner === wallet);
}

describe("分批搶購（售票方式 Batch）", function () {
  describe("建立活動", function () {
    it("參數不合理時建立失敗", async function () {
      const f = await loadFixture(deployFixture);
      await expect(f.createBatch({ batchSecs: 0 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createBatch({ batchSecs: 3601 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createBatch({ zones: [] })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createBatch({ zones: [{ price: PRICE, supply: 0 }] })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.createBatch({ maxPerPerson: 11 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      const now = await time.latest();
      await expect(f.createBatch({ regEnd: now + 5000, startTime: now + 4000 })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
    });

    it("建立後可查到票區、售票方式與規則；開賣前狀態為 Created，開賣後為 Drawn", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ transferLimit: 2, onePerHolder: true });
      const [info, status] = await f.ft.getEventInfo(ev.eventId);
      expect(info.mode).to.equal(BigInt(Mode.Batch));
      expect(info.zoneCount).to.equal(3n);
      expect(info.batchSecs).to.equal(10n);
      expect(info.transferLimit).to.equal(2n);
      expect(info.onePerHolder).to.equal(true);
      expect(status).to.equal(Status.Created);
      const zones = await f.ft.getZones(ev.eventId);
      expect(zones.map((z) => Number(z.supply))).to.deep.equal([2, 3, 5]);
      await toBatch(ev, 0);
      expect(await f.ft.statusOf(ev.eventId)).to.equal(Status.Drawn);
    });

    it("直接呼叫售票模組（不經主合約）一律失敗", async function () {
      const f = await loadFixture(deployFixture);
      const now = await time.latest();
      const p = { mode: 1, maxPerPerson: 1, royaltyBps: 0, transferLimit: 1, onePerHolder: false, batchSecs: 10, regStart: now + 10, regEnd: now + 100, startTime: now + 200, revealDeadline: 0 };
      await expect(f.sales.createEvent(p, [{ price: PRICE, supply: 1, accessible: false }], ethers.ZeroHash)).to.be.revertedWithCustomError(f.sales, "WrongStatus");
    });

    it("主合約拒收直接轉入的款項", async function () {
      const f = await loadFixture(deployFixture);
      await expect(f.fans[0].sendTransaction({ to: f.contract, value: PRICE })).to.be.reverted;
    });
  });

  describe("下單", function () {
    it("開賣前、停售後下單失敗；金額不對失敗；抽選函式不能用在搶購活動", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await toBatch(ev, 0);
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 1, { value: PRICE * 2n })).to.be.revertedWithCustomError(f.ft, "WrongPayment");
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 3, 1, { value: PRICE })).to.be.revertedWithCustomError(f.ft, "InvalidParams");
      await expect(f.register(f.fans[0], "did:a", ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await expect(f.ft.closeRegistration(ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await expect(f.ft.connect(f.fans[0]).claim(ev.eventId, 0)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.regEnd);
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("每人限購：持有＋未結算張數不得超過主辦方設定的上限", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ maxPerPerson: 3 });
      await toBatch(ev, 0);
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 4)).to.be.revertedWithCustomError(f.ft, "LimitReached");
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 2);
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 1, 2)).to.be.revertedWithCustomError(f.ft, "LimitReached");
      await f.order(f.fans[0], "did:a", ev.eventId, 1, 1);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      expect(await f.ft.held(ev.eventId, (await f.makePass(f.fans[0], "did:a", ev.eventId)).nullifier)).to.equal(3n);
      await toBatch(ev, 2);
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "LimitReached");
    });

    it("R-11：同一個 ME ID 換錢包下單 → 限購照樣生效（上限 1 時第二筆失敗）", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ maxPerPerson: 1 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:scalper", ev.eventId, 2, 1);
      for (const w of f.fans.slice(1, 5)) {
        await expect(f.order(w, "did:scalper", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "LimitReached");
      }
    });
  });

  describe("批次結算", function () {
    it("這一批還沒結束不能結算；沒有訂單時結算失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await expect(f.ft.settleBatch(ev.eventId, 10)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 1);
      await expect(f.ft.settleBatch(ev.eventId, 10)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
    });

    it("只有一筆訂單的批次：一次呼叫就配位，座號從 1 開始", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 1, 3);
      await toBatch(ev, 1);
      const rc = await (await f.ft.settleBatch(ev.eventId, 10)).wait();
      expect(parse(f.ft, rc, "OrderFilled")).to.have.length(1);
      const mine_ = await ticketsOf(f.ft, f.fans[0].address);
      expect(mine_.map((t) => [Number(t.zone), Number(t.seat)])).to.deep.equal([[1, 1], [1, 2], [1, 3]]);
      const [, z1] = await f.ft.getZones(ev.eventId);
      expect(z1.issued).to.equal(3n);
      await f.assertSolvent([ev.eventId]);
    });

    it("早一批一定優先：第一批買光後，第二批的訂單全額退款", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 0, 1);
      await f.order(f.fans[1], "did:b", ev.eventId, 0, 1);
      await toBatch(ev, 1);
      // 第一批還沒結算，所以第二批仍可下單（票數由結算決定）
      await f.order(f.fans[2], "did:c", ev.eventId, 0, 1);
      await toBatch(ev, 2);
      await f.settleAll(ev.eventId);
      expect(await ticketsOf(f.ft, f.fans[0].address)).to.have.length(1);
      expect(await ticketsOf(f.ft, f.fans[1].address)).to.have.length(1);
      expect(await ticketsOf(f.ft, f.fans[2].address)).to.have.length(0);
      expect(await f.ft.credits(f.fans[2].address)).to.equal(PRICE * 3n);
      // 售完之後不能再下單
      await expect(f.order(f.fans[3], "did:d", ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, "SoldOut");
      await f.assertSolvent([ev.eventId]);
    });

    it("同一批超賣：以區塊雜湊洗牌決定誰拿到票，任何人都能用鏈上資料重算", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 3 }], maxPerPerson: 2 });
      await toBatch(ev, 0);
      // 「腳本」在開賣後立刻下單，真人在同一批稍晚才下單：機率相同
      const buyers = f.fans.slice(0, 8).map((s, i) => ({ signer: s, did: `did:fan${i}`, qty: i % 3 === 0 ? 2 : 1 }));
      for (const b of buyers) await f.order(b.signer, b.did, ev.eventId, 0, b.qty);
      const orderLogs = await f.ft.queryFilter(f.ft.filters.Ordered(ev.eventId));
      await toBatch(ev, 1);
      const rc1 = await (await f.ft.settleBatch(ev.eventId, 3)).wait(); // 錨定
      expect(parse(f.ft, rc1, "BatchAnchored")).to.have.length(1);
      while ((await f.ft.settlement(ev.eventId)).cursor < 8n) await f.ft.settleBatch(ev.eventId, 3); // 分三次處理
      const randLog = (await f.ft.queryFilter(f.ft.filters.BatchRandomness(ev.eventId)))[0];
      const filledLogs = await f.ft.queryFilter(f.ft.filters.OrderFilled(ev.eventId));

      // 重算：依 Ordered 事件順序 + BatchRandomness 洗牌，依序配位
      const replay = replayBatch(
        orderLogs.map((l) => ({ wallet: l.args.wallet, zone: Number(l.args.zone), qty: Number(l.args.qty) })),
        randLog.args.randomness,
        { 0: 3 }
      );
      expect(filledLogs.map((l) => l.args.wallet)).to.deep.equal(replay.filled.map((o) => o.wallet));
      const sold = filledLogs.reduce((s, l) => s + Number(l.args.qty), 0);
      expect(sold).to.be.lte(3);
      const [z] = await f.ft.getZones(ev.eventId);
      expect(z.issued).to.equal(BigInt(sold));
      await f.assertSolvent([ev.eventId]);
    });

    it("第二批之後也能重算：洗牌用批次內的位置，與訂單在整個陣列的位置無關", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 5 }], maxPerPerson: 1 });
      await toBatch(ev, 0);
      for (let i = 0; i < 3; i++) await f.order(f.fans[i], `did:a${i}`, ev.eventId, 0, 1);
      await toBatch(ev, 1);
      for (let i = 3; i < 9; i++) await f.order(f.fans[i], `did:a${i}`, ev.eventId, 0, 1); // 6 人搶剩下的 2 張
      await toBatch(ev, 2);
      await f.settleAll(ev.eventId, 2); // 分多次處理，確認跨交易結果一樣
      const ordered = await f.ft.queryFilter(f.ft.filters.Ordered(ev.eventId));
      const rands = await f.ft.queryFilter(f.ft.filters.BatchRandomness(ev.eventId));
      const outcomes = [
        ...(await f.ft.queryFilter(f.ft.filters.OrderFilled(ev.eventId))).map((l) => ({ l, ok: true })),
        ...(await f.ft.queryFilter(f.ft.filters.OrderRefunded(ev.eventId))).map((l) => ({ l, ok: false })),
      ].sort((a, b) => a.l.blockNumber - b.l.blockNumber || a.l.index - b.l.index);
      let stock = 5;
      for (const batch of [0, 1]) {
        const orders = ordered.filter((l) => Number(l.args.batch) === batch).map((l) => ({ wallet: l.args.wallet, zone: 0, qty: 1 }));
        const r = rands.find((l) => Number(l.args.batch) === batch).args.randomness;
        const replay = replayBatch(orders, r, { 0: stock });
        const actual = outcomes.filter((o) => Number(o.l.args.batch) === batch);
        expect(actual.map((o) => o.l.args.wallet)).to.deep.equal(replay.order.map((o) => o.wallet));
        expect(actual.filter((o) => o.ok).map((o) => o.l.args.wallet)).to.deep.equal(replay.filled.map((o) => o.wallet));
        stock -= replay.filled.length;
      }
      expect(stock).to.equal(0);
    });

    it("超過 256 個區塊才結算：重新錨定，不使用可預測的 0", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 1);
      await f.order(f.fans[1], "did:b", ev.eventId, 2, 1);
      await toBatch(ev, 1);
      await f.ft.settleBatch(ev.eventId, 10);
      await mine(300);
      const rc = await (await f.ft.settleBatch(ev.eventId, 10)).wait();
      expect(parse(f.ft, rc, "BatchAnchored")).to.have.length(1);
      expect(parse(f.ft, rc, "OrderFilled")).to.have.length(0);
      await f.settleAll(ev.eventId);
      expect((await f.ft.queryFilter(f.ft.filters.OrderFilled(ev.eventId))).length).to.equal(2);
    });
  });

  describe("售完後的候補與釋出", function () {
    async function soldOut(f) {
      const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 2 }], maxPerPerson: 2 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 0, 2);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      return ev;
    }

    it("還有票時不能加入候補；售完後可以加入", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await expect(f.joinQueue(f.fans[1], "did:b", ev.eventId, PRICE * 3n, 0)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      const ev2 = await soldOut(f);
      await expect(f.joinQueue(f.fans[1], "did:b", ev2.eventId, PRICE, 0)).to.emit(f.ft, "QueueJoined");
      await expect(f.joinQueue(f.fans[1], "did:b", ev2.eventId, PRICE, 0)).to.be.revertedWithCustomError(f.ft, "AlreadyJoined");
    });

    it("售完後釋出的票只配給候補下一位（不放回去讓人撿），賣家拿回原價扣抽成", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await soldOut(f);
      await f.joinQueue(f.fans[1], "did:b", ev.eventId, PRICE, 0);
      await expect(f.order(f.fans[2], "did:c", ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, "SoldOut");
      const [t] = await ticketsOf(f.ft, f.fans[0].address);
      await expect(f.ft.connect(f.fans[0]).releaseToPool(t.tokenId)).to.emit(f.ft, "TicketMatched");
      expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[1].address);
      expect(await f.ft.credits(f.fans[0].address)).to.equal((PRICE * 9500n) / 10000n);
      // 抽成留在票款（活動開始後才結算給主辦方；取消時退回賣家）
      expect(await f.ft.credits(f.organizer.address)).to.equal(0n);
      expect(await f.ft.returnFees(ev.eventId, f.fans[0].address)).to.equal((PRICE * 500n) / 10000n);
      await f.assertSolvent([ev.eventId]);
    });

    it("開賣期間釋出的票：下一筆成交的訂單優先拿到它，賣家拿回原價", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 5 }], maxPerPerson: 2, royaltyBps: 0 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 0, 1);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      const [t] = await ticketsOf(f.ft, f.fans[0].address);
      await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
      await f.order(f.fans[1], "did:b", ev.eventId, 0, 2);
      await toBatch(ev, 2);
      await f.settleAll(ev.eventId);
      expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[1].address);
      expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
      const [z] = await f.ft.getZones(ev.eventId);
      expect(z.issued).to.equal(2n); // 只多配一個新座號
      await f.assertSolvent([ev.eventId]);
    });
  });

  describe("分票、轉讓次數與一人一張入場", function () {
    it("買 3 張：可分票 2 次＋主辦方設定的轉讓 1 次；用完後轉讓失敗", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ maxPerPerson: 4, transferLimit: 1 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 3);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      const holder = (await f.makePass(f.fans[0], "did:a", ev.eventId)).nullifier;
      expect(await f.ft.transfersLeft(ev.eventId, holder)).to.equal(3n);
      const mine_ = await ticketsOf(f.ft, f.fans[0].address);
      for (let i = 0; i < 3; i++) {
        const friend = f.fans[1 + i];
        await f.ft.connect(f.fans[0]).offerToFriend(mine_[i].tokenId, friend.address, 0);
        const p = await f.makePass(friend, `did:friend${i}`, ev.eventId);
        await f.ft.connect(friend).acceptFriendOffer(mine_[i].tokenId, p.nullifier, p.expiry, p.sig);
      }
      expect(await f.ft.transfersLeft(ev.eventId, holder)).to.equal(0n);
      // C-1：累計第 4 張仍在限購 4 內；不能因轉出再買第 5 張
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 1);
      await toBatch(ev, 2);
      await f.settleAll(ev.eventId);
      expect(await f.ft.transfersLeft(ev.eventId, holder)).to.equal(1n); // 買到第 4 張 → 分票次數 +1
      await expect(f.order(f.fans[0], "did:a", ev.eventId, 2, 1)).to.be.revertedWithCustomError(f.ft, "LimitReached");
    });

    it("主辦方設定轉讓 0 次、只買 1 張 → 不能轉讓", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ transferLimit: 0 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 1);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      const [t] = await ticketsOf(f.ft, f.fans[0].address);
      await expect(f.ft.connect(f.fans[0]).offerToFriend(t.tokenId, f.fans[1].address, 0)).to.be.revertedWithCustomError(f.ft, "LimitReached");
    });

    it("同一 ME ID 只能入場一張：第二張 HolderEntered；分給朋友後朋友可以入場", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ onePerHolder: true, maxPerPerson: 3 });
      await f.ft.connect(f.organizer).setGate(ev.eventId, f.gate.address, true);
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 2, 3);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      const [t1, t2, t3] = await ticketsOf(f.ft, f.fans[0].address);
      // 分一張給朋友
      await f.ft.connect(f.fans[0]).offerToFriend(t3.tokenId, f.fans[1].address, PRICE);
      const p = await f.makePass(f.fans[1], "did:friend", ev.eventId);
      await f.ft.connect(f.fans[1]).acceptFriendOffer(t3.tokenId, p.nullifier, p.expiry, p.sig, { value: PRICE });

      let c = await f.checkInSig(f.fans[0], t1.tokenId);
      await f.ft.connect(f.gate).checkIn(t1.tokenId, c.window, c.sig);
      c = await f.checkInSig(f.fans[0], t2.tokenId);
      await expect(f.ft.connect(f.gate).checkIn(t2.tokenId, c.window, c.sig)).to.be.revertedWithCustomError(f.ft, "HolderEntered");
      c = await f.checkInSig(f.fans[1], t3.tokenId);
      await expect(f.ft.connect(f.gate).checkIn(t3.tokenId, c.window, c.sig)).to.emit(f.ft, "CheckedIn");
    });
  });

  describe("取消與款項", function () {
    it("主辦方取消：未結算訂單、持有中的票、候補全部全額退款，代管歸零", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 2 }, { price: PRICE * 2n, supply: 5 }], maxPerPerson: 2 });
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 0, 2);
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId); // 票區 0 售完
      await f.joinQueue(f.fans[1], "did:b", ev.eventId, PRICE, 0);
      await f.order(f.fans[2], "did:c", ev.eventId, 1, 2); // 尚未結算
      await f.ft.connect(f.organizer).cancelEvent(ev.eventId);

      await f.settleAll(ev.eventId);
      for (const t of await ticketsOf(f.ft, f.fans[0].address)) await f.ft.refundCancelledTicket(t.tokenId);
      await f.ft.refundCancelled(ev.eventId, 0, 0);
      expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE * 2n);
      expect(await f.ft.credits(f.fans[1].address)).to.equal(PRICE);
      expect(await f.ft.credits(f.fans[2].address)).to.equal(PRICE * 4n);
      expect(await f.ft.escrow(ev.eventId)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });

    it("活動開始後主辦方結算票款；提領後資金守恆", async function () {
      const f = await loadFixture(deployFixture);
      const ev = await f.createBatch();
      await toBatch(ev, 0);
      await f.order(f.fans[0], "did:a", ev.eventId, 0, 2);
      await f.order(f.fans[1], "did:b", ev.eventId, 1, 1);
      await f.order(f.fans[2], "did:c", ev.eventId, 0, 1); // 同批超賣：其中一筆會被退款
      await toBatch(ev, 1);
      await f.settleAll(ev.eventId);
      await expect(f.ft.connect(f.organizer).settleRevenue(ev.eventId)).to.be.revertedWithCustomError(f.ft, "WrongStatus");
      await time.increaseTo(ev.params.startTime);
      await f.ft.connect(f.organizer).settleRevenue(ev.eventId);
      for (const s of [f.organizer, f.fans[0], f.fans[1], f.fans[2]]) {
        if ((await f.ft.credits(s.address)) > 0n) await f.ft.connect(s).withdraw();
      }
      expect(await f.ft.escrow(ev.eventId)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });
  });
});

// C-1、C-2：每場累計與停售後候補的回歸案例。
describe('WP-1 每場累計與停售候補', function () {
  const { batch, buy, holder, give, queue, did } = require('./wp1-helpers');
  it('C1-a 限購 2：買 2、轉出 1 後仍不能再買', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f);
    const ts = await buy(f, ev, 0, 2); await give(f, ev, ts[0].tokenId, 0, 1);
    await expect(f.order(f.fans[0], did(0), ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await f.assertSolvent([ev.eventId]);
  });
  it('C1-b 買 1 再買 3 成交，買第 5 張失敗，轉讓額度為設定值加 3', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 4 });
    await buy(f, ev, 0); await buy(f, ev, 0, 3);
    expect(await f.ft.bought(ev.eventId, await holder(f, ev, 0))).to.equal(4n);
    expect(await f.ft.transfersLeft(ev.eventId, await holder(f, ev, 0))).to.equal(4n);
    await expect(f.order(f.fans[0], did(0), ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await f.assertSolvent([ev.eventId]);
  });
  it('C1-c 受讓占持有額度，轉出後可以自行買入', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 1 });
    const [t] = await buy(f, ev, 1); await give(f, ev, t.tokenId, 1, 0);
    await expect(f.order(f.fans[0], did(0), ev.eventId, 0, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await give(f, ev, t.tokenId, 0, 2); await buy(f, ev, 0);
    expect(await f.ft.bought(ev.eventId, await holder(f, ev, 0))).to.equal(1n);
    await f.assertSolvent([ev.eventId]);
  });
  for (const mode of ['退票', '取消', '訂單接手', '候補接手']) {
    const code = { 退票: 'C1-f', 取消: 'C1-h', 訂單接手: 'C1-g', 候補接手: 'C1-g' }[mode];
    it(`${code} ${mode}後額度與轉讓次數符合規則`, async function () {
      const f = await loadFixture(deployFixture); const ev = await batch(f, { maxPerPerson: 1, transferLimit: 0, zones: [{ price: PRICE, supply: mode === '訂單接手' ? 2 : 1 }, { price: PRICE, supply: 5 }] });
      const [t] = await buy(f, ev, 0);
      if (mode === '退票') {
        await f.ft.connect(f.organizer).openRefundWindow(ev.eventId, ev.params.regEnd, 0, 1);
        await f.ft.connect(f.fans[0]).returnTicket(t.tokenId);
      } else if (mode === '取消') {
        await f.ft.connect(f.organizer).revokeTicket(t.tokenId, 1);
      } else {
        await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId);
        if (mode === '訂單接手') await buy(f, ev, 1);
        else {
          await queue(f, ev, 1);
        }
      }
      const n = await holder(f, ev, 0);
      if (mode === '取消') {
        await expect(f.order(f.fans[0], did(0), ev.eventId, 1, 1)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
        expect(await f.ft.bought(ev.eventId, n)).to.equal(1n);
      } else {
        expect(await f.ft.bought(ev.eventId, n)).to.equal(0n);
        await buy(f, ev, 0, 1, 1); expect(await f.ft.bought(ev.eventId, n)).to.equal(1n);
      }
      expect(await f.ft.transfersLeft(ev.eventId, n)).to.equal(0n);
      await f.assertSolvent([ev.eventId]);
    });
  }
  it('C1-i 已用轉讓次數不因釋出被接手及再買而返還', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { transferLimit: 0 });
    const ts = await buy(f, ev, 0, 2); await give(f, ev, ts[0].tokenId, 0, 1);
    await f.ft.connect(f.fans[0]).releaseToPool(ts[1].tokenId); await buy(f, ev, 2);
    const [t] = await buy(f, ev, 0);
    expect(await f.ft.bought(ev.eventId, await holder(f, ev, 0))).to.equal(2n);
    await expect(f.ft.connect(f.fans[0]).offerToFriend(t.tokenId, f.fans[3].address, 0)).to.be.revertedWithCustomError(f.ft, 'LimitReached');
    await f.assertSolvent([ev.eventId]);
  });
  it('C1-d 跨區候補者已買到上限時自動退款，票給下一位', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { zones: [{ price: PRICE, supply: 10 }, { price: PRICE, supply: 1 }] });
    const [y] = await buy(f, ev, 1, 1, 1); await buy(f, ev, 0);
    await queue(f, ev, 0, 1); await queue(f, ev, 2, 1); await buy(f, ev, 0);
    await expect(f.ft.connect(f.fans[1]).releaseToPool(y.tokenId)).to.emit(f.ft, 'QueueLeft');
    expect(await f.ft.ownerOf(y.tokenId)).to.equal(f.fans[2].address);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
    await f.assertSolvent([ev.eventId]);
  });
  it('C1-e 未結算 X 區與 Y 區配對占滿額度，Z 區退款，X 區仍成交', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f, { batchSecs: 100, zones: [{ price: PRICE, supply: 10 }, { price: PRICE, supply: 1 }, { price: PRICE, supply: 1 }] });
    const [y] = await buy(f, ev, 1, 1, 1); const [z] = await buy(f, ev, 2, 1, 2);
    await f.order(f.fans[0], did(0), ev.eventId, 0, 1);
    await queue(f, ev, 0, 1); await queue(f, ev, 0, 2);
    await f.ft.connect(f.fans[1]).releaseToPool(y.tokenId);
    await expect(f.ft.connect(f.fans[2]).releaseToPool(z.tokenId)).to.emit(f.ft, 'QueueLeft');
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
    await time.increase(101); await f.settleAll(ev.eventId);
    expect(await f.ft.bought(ev.eventId, await holder(f, ev, 0))).to.equal(2n);
    expect((await f.ft.ordersOf(ev.eventId, f.fans[0].address))[0].state).to.equal(1n);
    await f.assertSolvent([ev.eventId]);
  });
  it('C2-a 開賣期間未售完不能排候補', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f);
    await expect(queue(f, ev, 0)).to.be.revertedWithCustomError(f.ft, 'WrongStatus');
    await f.assertSolvent([ev.eventId]);
  });
  for (const first of [true, false]) it(`${first ? 'C2-b' : 'C2-c'} 停售未售完，${first ? '先釋出' : '先候補'}仍立即配對`, async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f); const [t] = await buy(f, ev, 0);
    await time.increaseTo(ev.params.regEnd);
    if (first) { await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId); await queue(f, ev, 1); }
    else { await queue(f, ev, 1); await f.ft.connect(f.fans[0]).releaseToPool(t.tokenId); }
    expect(await f.ft.ownerOf(t.tokenId)).to.equal(f.fans[1].address);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE * 9500n / 10000n);
    expect(await f.ft.unsold(ev.eventId << 8n)).to.equal(0n);
    expect((await f.ft.getZones(ev.eventId))[0].issued).to.equal(1n);
    await f.assertSolvent([ev.eventId]);
  });
  it('C2-d 停售後池中沒票，退出候補全額退款', async function () {
    const f = await loadFixture(deployFixture); const ev = await batch(f); await time.increaseTo(ev.params.regEnd);
    await queue(f, ev, 0); await f.ft.connect(f.fans[0]).leaveQueue(ev.eventId, 0, 0);
    expect(await f.ft.credits(f.fans[0].address)).to.equal(PRICE);
    expect((await f.ft.getZones(ev.eventId))[0].issued).to.equal(0n);
    await f.assertSolvent([ev.eventId]);
  });
});
