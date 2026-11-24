const UNASSIGNED_ZONE = 255;

export function countLotteryWaiting(event, queue) {
  if (event.mode !== "lottery" || event.status !== "Drawn") return 0;
  return queue.filter((entry) => entry.assigned === UNASSIGNED_ZONE && !entry.withdrawn && !entry.settled).length;
}
