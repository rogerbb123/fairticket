import assert from "node:assert/strict";
import { test } from "node:test";
import { countLotteryWaiting } from "../src/lib/organizerStats.js";

const drawn = { mode: "lottery", status: "Drawn", winners: 2 };
const entry = (assigned, flags = {}) => ({ assigned, withdrawn: false, settled: false, ...flags });

test("counts an early unassigned entry even when a later entry wins", () => {
  const queue = [entry(0), entry(255), entry(1, { settled: true }), entry(255, { settled: true })];
  assert.equal(countLotteryWaiting(drawn, queue), 1);
});

test("single zone: counts active original and late candidates, excludes withdrawn and settled", () => {
  const queue = [entry(0), entry(0, { settled: true }), entry(255), entry(255, { withdrawn: true }), entry(255, { settled: true }), entry(255)];
  assert.equal(countLotteryWaiting(drawn, queue), 2);
});

test("pending or cancelled lotteries and batch sales do not show an active lottery waitlist", () => {
  const queue = [entry(255)];
  for (const status of ["Created", "Registering", "Closed", "Drawing", "Cancelled"]) {
    assert.equal(countLotteryWaiting({ ...drawn, status, winners: 0 }, queue), 0, status);
  }
  assert.equal(countLotteryWaiting({ ...drawn, mode: "batch", winners: 0 }, queue), 0);
});
