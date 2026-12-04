/** 依成交紀錄前的領票事件還原每筆訂單票號，包含候補池重用的舊票號。 */
export function orderSeatStates(orders, filled, claimed, owned) {
  const remaining = [...filled];
  const held = new Set(owned.filter((t) => !t.refunded && !t.inPool).map((t) => t.tokenId));
  return orders.map((order) => {
    if (order.state !== "filled") return null;
    const index = remaining.findIndex((log) => Number(log.args.batch) === order.batch
      && Number(log.args.zone) === order.zone && Number(log.args.qty) === order.qty
      && log.args.nullifier === order.nullifier);
    if (index < 0) return null;
    const [log] = remaining.splice(index, 1);
    const ids = claimed.filter((c) => c.transactionHash === log.transactionHash && c.index < log.index)
      .sort((a, b) => a.index - b.index).slice(-order.qty).map((c) => Number(c.args.tokenId));
    if (ids.length !== order.qty) return null;
    const count = ids.filter((id) => held.has(id)).length;
    return count === ids.length ? "held" : count > 0 ? "partial" : "gone";
  });
}
