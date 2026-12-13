import assert from "node:assert/strict";
import test from "node:test";
import { CandleStore } from "../src/candles.ts";
import type { Candle } from "../src/contracts.ts";
import { createLifecycleRecorder } from "../src/lifecycle.ts";
import { instrument, minute, row, start, tick } from "./fixtures.ts";

test("a provisional candle reconciles directly and compares only observed OHLC", () => {
  const store = new CandleStore(instrument, "1min");
  const recorder = createLifecycleRecorder();
  store.applyHistory([row(0)], start + 20_000);
  recorder.observe("1min", store.bars);
  store.applyTick(tick(24_000, 125));
  recorder.observe("1min", store.bars);
  store.applyHistory([row(0, { high: "120" })], start + minute);
  recorder.observe("1min", store.bars);
  const observed = recorder.inspect("1min", start)!;
  assert.deepEqual(observed.stages, ["Open REST candle", "Provisional REST + quotes", "Reconciled"]);
  assert.equal(observed.firstWasOfficial, false);
  assert.equal(observed.comparison?.before.high, 125);
  assert.equal(observed.comparison?.after.high, 120);
});

test("an official candle first received with repair metadata has no earlier comparison", () => {
  const store = new CandleStore(instrument, "1min");
  const recorder = createLifecycleRecorder();
  store.applyTick(tick(1_000, 125));
  store.applyHistory([row(0)], start + minute);
  assert.equal(store.bars[0]!.valuesChanged, true);
  recorder.observe("1min", store.bars);
  assert.deepEqual(recorder.inspect("1min", start), {
    stages: ["Official"], firstWasOfficial: true, shortened: false, comparison: undefined,
  });
  store.applyHistory([row(0, { high: "130" })], start + 2 * minute);
  recorder.observe("1min", store.bars);
  assert.deepEqual(recorder.inspect("1min", start)?.stages, ["Official", "Reconciled"]);
  assert.equal(recorder.inspect("1min", start)?.comparison?.before.high, 110);
});

test("unchanged updates do not consume slots and volume-only repair does not imply OHLC changes", () => {
  const store = new CandleStore(instrument, "1min");
  const recorder = createLifecycleRecorder();
  store.applyHistory([row(0, { volume: "1" })], start + 1_000);
  for (let i = 0; i < 15; i++) recorder.observe("1min", store.bars.map(bar => ({ ...bar })));
  assert.equal(recorder.inspect("1min", start)?.shortened, false);
  store.applyHistory([row(0, { volume: "2" })], start + minute);
  recorder.observe("1min", store.bars);
  assert.deepEqual(recorder.inspect("1min", start)?.stages, ["Open REST candle", "Reconciled"]);
  assert.equal(recorder.inspect("1min", start)?.comparison, undefined);
});

test("observations are bounded, evicted with the supplied store, and absent for gaps", () => {
  const store = new CandleStore(instrument, "1min", { maxBars: 2 });
  const recorder = createLifecycleRecorder();
  for (let i = 0; i < 12; i++) {
    store.applyTick(tick(i, 100 + i));
    recorder.observe("1min", store.bars);
  }
  assert.equal(recorder.inspect("1min", start)?.shortened, true);
  assert.deepEqual(recorder.inspect("1min", start)?.stages, ["Provisional quotes"]);
  store.applyHistory([row(2)], start + 3 * minute);
  recorder.observe("1min", store.bars);
  assert.equal(recorder.inspect("1min", start + minute), undefined);
  store.applyHistory([row(3)], start + 4 * minute);
  recorder.observe("1min", store.bars);
  assert.equal(recorder.inspect("1min", start), undefined);
});

test("source changes clear every timeframe and reset clears even without a source change", () => {
  const store = new CandleStore(instrument, "1min");
  store.applyHistory([row(0)], start + minute);
  const recorder = createLifecycleRecorder();
  const other: Candle = { ...store.bars[0]!, interval: "5min" };
  recorder.setSource("synthetic");
  recorder.observe("1min", store.bars);
  recorder.observe("5min", [other]);
  recorder.setSource("synthetic");
  assert.ok(recorder.inspect("1min", start));
  recorder.setSource("live");
  assert.equal(recorder.inspect("1min", start), undefined);
  assert.equal(recorder.inspect("5min", start), undefined);
  recorder.observe("1min", store.bars);
  recorder.reset();
  assert.equal(recorder.inspect("1min", start), undefined);
});
