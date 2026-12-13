import assert from "node:assert/strict";
import test from "node:test";
import { CandleStore } from "../src/candles.ts";
import { marketSnapshot, sparkline } from "../src/market.ts";
import { instrument, minute, row, start, tick } from "./fixtures.ts";

test("the market strip and health timeline leave gaps empty and reflect actual repairs", () => {
  const store = new CandleStore(instrument, "1min");
  assert.equal(marketSnapshot(store.bars), null);
  store.applyHistory([row(0)], start + minute);
  store.applyTick(tick(2 * minute, 120));
  store.applyTick(tick(2 * minute + 100, 114));
  const before = marketSnapshot(store.bars)!;
  assert.deepEqual(before.slots, ["official", "gap", "pending"]);
  assert.equal(before.delta, -6);
  assert.equal(before.percent, -5);
  assert.equal(before.high, 120);
  assert.equal(before.low, 90);
  assert.equal(sparkline(store.bars).line.split("M").length, 3);
  store.applyHistory([row(2)], start + 3 * minute);
  const after = marketSnapshot(store.bars)!;
  assert.deepEqual(after.slots, ["official", "gap", "fixed"]);
  assert.equal(after.high, 110);
  assert.equal(store.bars.length, 2);
});

test("large gaps are bounded by the displayed time window", () => {
  const store = new CandleStore(instrument, "1min");
  store.applyHistory([row(0), row(10_000)], start + 10_001 * minute);
  const summary = marketSnapshot(store.bars)!;
  assert.equal(summary.slots.length, 96);
  assert.equal(summary.gaps, 95);
  assert.equal(summary.start, start + 9905 * minute);
});
