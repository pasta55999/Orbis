import assert from "node:assert/strict";
import { test } from "node:test";
import { CandleStore, priceTick } from "../src/candles.ts";
import { instrument, minute, row, start, tick } from "./fixtures.ts";

test("history is sorted, validated, deduplicated and does not fabricate gaps or volume", () => {
  const store = new CandleStore(instrument, "1min");
  const result = store.applyHistory([
    row(2, { volume: "0" }), row(0), row(0), row(0, { close: "101" }),
    row(3, { high: "99" }), row(4, { close: "" }), row(5, { volume: "-1" }),
    row(6, { datetime: "2025-02-30 00:00:00" }), row(7, { open: null }),
    row(8, { datetime: "2025-01-01 00:08:01" }), row(9, { low: "Infinity" }),
  ], start + 10 * minute);

  assert.deepEqual(result, { updated: 2, invalid: 7, conflicts: 1 });
  assert.deepEqual(store.bars.map(bar => [bar.startMs, bar.close, bar.volume]), [
    [start, 105, null], [start + 2 * minute, 105, 0],
  ]);
  assert.deepEqual(store.bars[0]?.instrument, instrument);
  assert.equal(store.bars[0]?.origin, "provider");
  assert.equal(store.bars[0]?.provisional, false);
});

test("UNIX seconds normalize to milliseconds; live OHLC uses event-time order and arrival ties", () => {
  const store = new CandleStore(instrument, "1min");
  const first = priceTick({ timestamp: (start + 10_000) / 1000, price: 100, day_volume: 999 });
  assert.deepEqual(first, tick(10_000, 100));
  assert.equal(priceTick({ timestamp: start, price: 100 }), null);
  assert.equal(priceTick({ timestamp: start / 1000, price: "100" }), null);
  store.applyTick(first!);
  store.applyTick(tick(30_000, 105));
  store.applyTick(tick(5_000, 97));
  store.applyTick(tick(20_000, 120));
  store.applyTick(tick(30_000, 102));
  assert.equal(store.applyTick(tick(30_000, 105)), "duplicate");
  const [bar] = store.bars;
  assert.deepEqual([bar.open, bar.high, bar.low, bar.close, bar.volume], [97, 120, 97, 102, null]);
  assert.equal(bar.origin, "quote");
  assert.equal(bar.provisional, true);
  assert.equal(store.applyTick(tick(40_000, NaN)), "invalid");
});

test("live ticks extend open REST OHLC provisionally; closed REST takes precedence", () => {
  const store = new CandleStore(instrument, "1min");
  store.applyHistory([row(0, { volume: "42" })], start + 40_000);
  assert.equal(store.bars[0].provisional, true);
  store.applyTick(tick(45_000, 111));
  assert.deepEqual([store.bars[0].open, store.bars[0].high, store.bars[0].low, store.bars[0].close, store.bars[0].volume],
    [100, 111, 90, 111, null]);
  assert.equal(store.bars[0].origin, "provider+quote");
  assert.equal(store.bars[0].provisional, true);
  store.applyTick(tick(30_000, 85));
  assert.deepEqual([store.bars[0].open, store.bars[0].low, store.bars[0].close], [100, 85, 111]);
  assert.equal(store.applyHistory([row(0)], start + 50_000).updated, 0);
  const repairedAt = start + minute;
  assert.equal(store.applyHistory([row(0, { high: "113" })], repairedAt).updated, 1);
  const [bar] = store.bars;
  assert.deepEqual([bar.high, bar.origin, bar.provisional, bar.reconciled, bar.valuesChanged, bar.repairedAtMs],
    [113, "provider", false, true, true, repairedAt]);
  assert.equal(store.applyHistory([row(0, { high: "113" })], repairedAt + minute).updated, 0);
  assert.strictEqual(store.bars[0], bar);
  assert.equal(store.applyTick(tick(55_000, 200)), "provider");
  assert.equal(store.applyHistory([row(0, { high: "114" })], repairedAt + minute).updated, 1);
  assert.equal(store.bars[0].high, 114);
});

test("reconciliation without changed OHLC or volume still updates provenance", () => {
  const store = new CandleStore(instrument, "1min");
  store.applyTick(tick(0, 100));
  const flat = row(0, { high: "100", low: "100", close: "100" });
  store.applyHistory([flat], start + minute);
  const [bar] = store.bars;
  assert.equal(bar.reconciled, true);
  assert.equal(bar.valuesChanged, false);
});

test("each native timeframe buckets by UTC, and only a bounded tail accepts late ticks", () => {
  for (const [interval, step] of [["1min", 1], ["5min", 5], ["15min", 15]] as const) {
    const store = new CandleStore(instrument, interval);
    store.applyTick(tick((step * 3 + 1 / 2) * minute, 100));
    assert.equal(store.applyTick(tick((step * 2 + 1 / 2) * minute, 95)), "updated");
    assert.equal(store.applyTick(tick((step + 1 / 2) * minute, 90)), "outside-tail");
    assert.deepEqual(store.bars.map(bar => [bar.interval, bar.startMs]), [
      [interval, start + 2 * step * minute], [interval, start + 3 * step * minute],
    ]);
  }
});

test("history and live append respect retention; closed history can repair an oversized quote bucket", () => {
  const store = new CandleStore(instrument, "1min", { maxBars: 3, maxTicksPerBucket: 2 });
  store.applyHistory(Array.from({ length: 5 }, (_, i) => row(i)), start + 5 * minute);
  assert.deepEqual(store.bars.map(bar => bar.startMs), [2, 3, 4].map(i => start + i * minute));
  assert.equal(store.applyTick(tick(5 * minute, 100)), "updated");
  assert.equal(store.applyTick(tick(5 * minute + 1, 102)), "updated");
  assert.equal(store.applyTick(tick(5 * minute + 2, 110)), "overflow");
  assert.equal(store.bars.at(-1)?.high, 102);
  assert.ok(store.bars.length <= 3);
  assert.equal(store.applyHistory([row(5, { high: "115" })], start + 6 * minute).updated, 1);
  assert.equal(store.bars.at(-1)?.high, 115);
});
