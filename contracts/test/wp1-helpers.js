// C-1～C-5：回歸測試共用操作，部署沿用 helpers 的 deployFairTicket。
const { time } = require('@nomicfoundation/hardhat-network-helpers');
const { PRICE } = require('./helpers');
async function batch(f, overrides = {}) {
  const ev = await f.createBatch({ zones: [{ price: PRICE, supply: 20 }], maxPerPerson: 2, ...overrides });
  await time.increaseTo(ev.params.regStart);
  return ev;
}
const did = (i) => `did:wp1:${i}`;
async function buy(f, ev, i, qty = 1, zone = 0) {
  await f.order(f.fans[i], did(i), ev.eventId, zone, qty);
  await time.increase(ev.params.batchSecs + 1);
  await f.settleAll(ev.eventId);
  return owned(f, i);
}
async function owned(f, i) {
  return (await f.ft.getTickets(1, 1000)).filter(t => t.owner === f.fans[i].address);
}
async function holder(f, ev, i) { return (await f.makePass(f.fans[i], did(i), ev.eventId)).nullifier; }
async function give(f, ev, tokenId, from, to) {
  await f.ft.connect(f.fans[from]).offerToFriend(tokenId, f.fans[to].address, 0);
  const p = await f.makePass(f.fans[to], did(to), ev.eventId);
  await f.ft.connect(f.fans[to]).acceptFriendOffer(tokenId, p.nullifier, p.expiry, p.sig);
}
async function queue(f, ev, i, zone = 0) {
  const zs = await f.ft.getZones(ev.eventId);
  return f.joinQueue(f.fans[i], did(i), ev.eventId, zs[zone].price, zone);
}
module.exports = { batch, buy, owned, holder, give, queue, did };
