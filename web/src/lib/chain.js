import { formatEther } from "ethers";
import { areaOfSeat } from "./tiers";
import { STATUS } from "./config";

export const MODE = ["lottery", "batch"];
export const ORDER_STATE = ["pending", "filled", "refunded"];

export function normalizeEvent(id, info, effective) {
  return {
    id: Number(id),
    organizer: info.organizer,
    mode: MODE[Number(info.mode)] || "lottery",
    maxPerPerson: Number(info.maxPerPerson),
    royaltyBps: Number(info.royaltyBps),
    transferLimit: Number(info.transferLimit),
    onePerHolder: info.onePerHolder,
    zoneCount: Number(info.zoneCount),
    batchSecs: Number(info.batchSecs),
    regStart: Number(info.regStart),
    regEnd: Number(info.regEnd),
    startTime: Number(info.startTime),
    revealDeadline: Number(info.revealDeadline),
    seedCommit: info.seedCommit,
    drawBlock: Number(info.drawBlock),
    randomness: info.randomness,
    drawCursor: Number(info.drawCursor),
    winners: Number(info.winners),
    status: STATUS[Number(effective)],
    refundUntil: Number(info.refundUntil),
    refundFeeBps: Number(info.refundFeeBps),
  };
}

/**
 * 讀取一場活動。票區（zones）每區有 price、supply、issued（已配出座號）、left（剩餘）。
 * 為了相容抽選的畫面：price = 第一個票區的價格、supply = 總張數。
 */
export async function loadEvent(contract, id) {
  const [info, effective] = await contract.getEventInfo(id);
  if (info.organizer === "0x0000000000000000000000000000000000000000") return null;
  const ev = normalizeEvent(id, info, effective);
  const zones = await contract.getZones(id);
  ev.zones = zones.map((z, i) => ({ index: i, price: z.price, supply: Number(z.supply), issued: Number(z.issued), left: Number(z.supply) - Number(z.issued), accessible: z.accessible }));
  ev.price = ev.zones[0]?.price ?? 0n;
  ev.supply = ev.zones.reduce((s, z) => s + z.supply, 0);
  ev.sold = ev.zones.reduce((s, z) => s + z.issued, 0);
  if (ev.mode === "lottery") {
    // 完成排序後進度固定，後續候補不會增加報名人數；取消途中則讀截止紀錄。
    if (ev.status === "Drawn") ev.entrants = ev.drawCursor;
    else if (ev.status === "Cancelled" && ev.drawBlock) {
      const [closed] = await queryLogs(contract, contract.filters.RegistrationClosed(id), Math.max(0, ev.drawBlock - 5));
      ev.entrants = closed ? Number(closed.args.entrants) : Number(await contract.queueLength(id, 0));
    } else ev.entrants = Number(await contract.queueLength(id, 0));
  }
  else ev.orders = Number(await contract.ordersLength(id));
  return ev;
}

export async function loadAllEvents(contract) {
  const n = Number(await contract.nextEventId());
  const ids = Array.from({ length: n - 1 }, (_, i) => i + 1);
  return (await Promise.all(ids.map((id) => loadEvent(contract, id)))).filter(Boolean);
}

export async function loadTickets(contract) {
  const n = Number(await contract.nextTokenId());
  const out = [];
  for (let from = 1; from < n; from += 500) {
    const page = await contract.getTickets(from, from + 500);
    for (const t of page) {
      out.push({
        tokenId: Number(t.tokenId),
        eventId: Number(t.eventId),
        owner: t.owner,
        holder: t.holder,
        used: t.used,
        inPool: t.inPool,
        refunded: t.refunded,
        zone: Number(t.zone),
        seat: Number(t.seat),
        companion: t.companion,
        offerTo: t.offerTo,
        offerPrice: t.offerPrice,
      });
    }
  }
  return out;
}

/** 讀取某票區的登記／候補名單（抽選固定是票區 0），附上目前輪到的位置 head */
export async function loadQueue(contract, eventId, zone = 0) {
  const [len, head] = await Promise.all([contract.queueLength(eventId, zone), contract.queueHead(eventId, zone)]);
  const out = [];
  for (let off = 0; off < Number(len); off += 500) {
    const page = await contract.getQueue(eventId, zone, off, 500);
    page.forEach((e, i) => out.push({
      position: off + i, zone, nullifier: e.nullifier, wallet: e.wallet, withdrawn: e.withdrawn, settled: e.settled,
      pref1: Number(e.pref1), pref2: Number(e.pref2), assigned: Number(e.assigned),
    }));
  }
  out.head = Number(head);
  return out;
}

/** 候補排第幾位：從目前輪到的位置到自己之間，還在等待、而且想要同一個票區的人數 + 1（中籤者不算） */
export function waitlistRank(queue, ev, position) {
  const me = queue[position];
  const wants = (e) => !me || e.pref1 === me.pref1 || e.pref2 === me.pref1 || e.pref1 === me.pref2;
  let rank = 0;
  for (let i = queue.head ?? 0; i <= position && i < queue.length; i++) {
    const e = queue[i];
    if (!e.withdrawn && !e.settled && e.assigned === 255 && wants(e)) rank++;
  }
  return rank;
}

/** 某錢包在分批搶購活動的訂單 */
export async function loadMyOrders(contract, eventId, wallet) {
  const list = await contract.ordersOf(eventId, wallet);
  return list.map((o) => ({ zone: Number(o.zone), qty: Number(o.qty), batch: Number(o.batch), state: ORDER_STATE[Number(o.state)], nullifier: o.nullifier }));
}

/** 退票期是否開放中 */
export const refundOpen = (ev, now) => ev.status === "Drawn" && ev.refundUntil > now && now < ev.startTime;

// ── 顯示用 ──

const ZONE_FALLBACK_COLORS = ["#ff5a1f", "#ffb347", "#f5c400", "#0f8a5f", "#c2410c", "#8c6a55"];

/** 票區名稱與顏色：活動資訊（鏈下）沒有時用「A 區、B 區…」 */
export function zoneInfo(meta, ev, zone) {
  const m = meta?.zones?.[zone];
  const name = m?.name || (ev && ev.zoneCount <= 1 ? "全區" : ev && ev.zoneCount > 26 ? `第 ${zone + 1} 區` : `${String.fromCharCode(65 + zone)} 區`);
  return {
    name, color: m?.color || ZONE_FALLBACK_COLORS[zone % ZONE_FALLBACK_COLORS.length], obstructed: !!m?.obstructed, note: m?.note || "",
    tier: m?.tier || "", // 粉絲挑區：屬於哪個價位
    areas: Array.isArray(m?.areas) ? m.areas : [], // 系統配區：依序配到的小區 [{ name, seats }]
  };
}

/** 票區的完整名稱：粉絲挑區會帶價位名（搖滾 A 區） */
export function zoneLabel(meta, ev, zone) {
  const z = zoneInfo(meta, ev, zone);
  return z.tier && z.tier !== z.name ? `${z.tier} ${z.name}` : z.name;
}

/** 座位標籤，例如「搖滾 A 區 012 號」；系統配區依座號算出小區，例如「看台 左區 012 號」 */
/** 票號的顯示格式：No.000012（鏈上編號，全平台共用一個流水號，不是座位） */
export const ticketNo = (id) => `No.${String(id).padStart(6, "0")}`;

export function seatLabel(meta, ev, t) {
  const head = zoneLabel(meta, ev, t?.zone || 0);
  if (!t?.seat) return head;
  const at = areaOfSeat(zoneInfo(meta, ev, t.zone).areas, t.seat);
  const seat = at ? at.seat : Number(t.seat);
  return `${head}${at ? ` ${at.area}` : ""} ${String(seat).padStart(3, "0")} 號${t.companion ? "（陪同）" : ""}`;
}

/** 票價區間，例如「0.01 – 0.03 MEC」 */
export function priceRange(ev) {
  const ps = (ev.zones || []).map((z) => z.price);
  if (!ps.length) return mec(ev.price || 0n);
  const lo = ps.reduce((a, b) => (b < a ? b : a));
  const hi = ps.reduce((a, b) => (b > a ? b : a));
  return lo === hi ? mec(lo) : `${mec(lo).replace(" MEC", "")} – ${mec(hi)}`;
}

/** 票區剩餘狀態：剩超過一半寫熱賣中；剩一半以下寫剩幾張（快賣完時加上警示色） */
export function zoneStock(z) {
  if (z.left <= 0) return { key: "soldout", label: "已售完", tone: "" };
  if (z.left > z.supply / 2) return { key: "hot", label: "熱賣中", tone: "brand" };
  const few = z.left <= Math.max(3, Math.ceil(z.supply * 0.1));
  return { key: few ? "few" : "left", label: `剩 ${z.left} 張`, tone: few ? "warn" : "ok" };
}

/**
 * 給粉絲看的售票狀態（取代合約的 Status 名稱）：
 * 抽選：即將開放／登記中／等待開獎／開獎中／已開獎／已取消
 * 搶購：即將開賣／販售中／已售完／已停售／已取消
 */
export function saleState(ev, now) {
  if (ev.status === "Cancelled") return { key: "cancelled", label: "已取消", tone: "bad" };
  if (ev.mode === "batch") {
    if (now < ev.regStart) return { key: "upcoming", label: "即將開賣", tone: "" };
    if (ev.sold >= ev.supply) return { key: "soldout", label: "已售完", tone: "warn" };
    if (now < ev.regEnd) return { key: "selling", label: "販售中", tone: "brand" };
    return { key: "ended", label: "已停售", tone: "" };
  }
  return null;
}

export const mec = (wei) => {
  const s = formatEther(wei);
  return `${s.includes(".") ? s.replace(/\.?0+$/, "") : s} MEC`;
};

export const short = (addr) => (addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "");

export function fmtTime(unix) {
  return new Date(unix * 1000).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

// 批次名稱：開賣搶購時說「第 N 批」；賣久了批次編號會到幾千，改用這一批的開始時間
export function batchName(ev, batch) {
  if (batch < 100) return `第 ${batch + 1} 批`;
  const t = new Date((ev.regStart + batch * ev.batchSecs) * 1000);
  return `${t.toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })} 那一批`;
}

export function fmtCountdown(sec) {
  if (sec <= 0) return "時間到";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d} 天 ${h} 小時`;
  if (h > 0) return `${h} 小時 ${m} 分`;
  return `${m} 分 ${s} 秒`;
}

/**
 * 先整段查詢合約事件；快取無法回答且節點拒絕時，改為每 9,000 塊一段。
 * 用法：queryLogs(contract, contract.filters.Registered(id), cfg.deployBlock)
 */
/**
 * 我轉出去的票：轉讓給朋友（TicketTransferred）或釋出後被候補者原價接手（TicketMatched）。
 * eventId 不給時查全部活動；之後又轉回自己手上的票由呼叫端用「目前持有」排除。
 */
export async function loadTransfersOut(contract, fromBlock, address, eventId = null) {
  const me = address.toLowerCase();
  const [sent, matched] = await Promise.all([
    queryLogs(contract, contract.filters.TicketTransferred(eventId), fromBlock),
    queryLogs(contract, contract.filters.TicketMatched(eventId), fromBlock),
  ]);
  const out = new Map(); // 同一張票轉出多次只留最後一次
  for (const l of [...sent, ...matched].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)) {
    const from = (l.eventName === "TicketTransferred" ? l.args.from : l.args.seller).toLowerCase();
    const to = l.eventName === "TicketTransferred" ? l.args.to : l.args.buyer;
    if (from === me) out.set(Number(l.args.tokenId), { eventId: Number(l.args.eventId), tokenId: Number(l.args.tokenId), to, viaPool: l.eventName === "TicketMatched" });
  }
  return [...out.values()];
}

export async function queryLogs(contract, filter, fromBlock = 0, step = 9000, parallel = 6) {
  const latest = await contract.runner.provider.getBlockNumber();
  const from = Number(fromBlock) || 0;
  if (from > latest) return [];
  try { return await contract.queryFilter(filter, from, latest); }
  catch { /* 快取尚未備妥或節點拒絕，沿用分段查詢。 */ }
  const starts = [];
  for (let start = Number(fromBlock) || 0; start <= latest; start += step) starts.push(start);
  // 測試網越跑越久、段數越多：一次送 parallel 段，不要一段等一段（每段約 0.3 秒）；結果照區塊順序接回去
  const pages = new Array(starts.length);
  for (let i = 0; i < starts.length; i += parallel) {
    await Promise.all(starts.slice(i, i + parallel).map((start, j) =>
      contract.queryFilter(filter, start, Math.min(start + step - 1, latest)).then((logs) => { pages[i + j] = logs; })));
  }
  return pages.flat();
}
