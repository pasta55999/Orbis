import assert from "node:assert/strict";
import test from "node:test";
import { createFeed } from "../src/feed.ts";
import type { Candle, HistorySnapshot, Interval, StreamEvent } from "../src/contracts.ts";

function harness() {
  const requests: { interval: Interval; signal: AbortSignal; resolve: (history: HistorySnapshot) => void }[] = [];
  const frames: { interval: Interval; bars: Candle[] }[] = [];
  let subscriptions = 0;
  let closed = 0;
  let emit!: (event: StreamEvent) => void;
  const feed = createFeed({
    onData(interval, bars) { frames.push({ interval, bars: [...bars] }); },
    onStatus() {},
    onHistoryError(error) { assert.equal(error, null); },
  }, {
    fetchHistory(interval, signal) {
      return new Promise(resolve => requests.push({ interval, signal, resolve }));
    },
    subscribe(receive) {
      subscriptions++;
      emit = receive;
      return () => { closed++; };
    },
  });
  const t = Date.UTC(2025, 0, 1, 8);
  const tick = (offset: number, price: number) => emit({ type: "tick", tick: { timeMs: t + offset, price } });
  const respond = (index: number) => {
    const { interval, resolve } = requests[index];
    resolve({
      mode: "synthetic", instrument: { provider: "Fixture", symbol: "BTC/USD", venue: "Example" },
      interval, asOfMs: t + 30_000,
      rows: [{ datetime: "2025-01-01 07:45:00", open: 5, high: 7, low: 4, close: 6 }],
    });
  };
  return { feed, requests, frames, tick, respond, subscriptions: () => subscriptions, closed: () => closed, t };
}

test("a single subscription serves native timeframes; rapid switches discard late history and replay in-flight ticks", async () => {
  const h = harness();
  const stale = h.feed.setInterval("1min");
  const selected = h.feed.setInterval("5min");
  assert.equal(h.requests[0].signal.aborted, true);
  h.tick(30_000, 10);
  h.respond(1);
  await selected;
  h.respond(0);
  await stale;
  assert.equal(h.frames.at(-1)?.interval, "5min");
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.origin, "quote");

  const next = h.feed.setInterval("15min");
  h.tick(330_000, 12);
  h.respond(2);
  await next;
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.startMs, h.t);
  await h.feed.setInterval("5min");
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.startMs, h.t + 300_000);
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.close, 12);
  assert.equal(h.requests.length, 3);
  assert.equal(h.subscriptions(), 1);
  h.feed.destroy();
});

test("destroy closes the stream once and ignores pending history and late ticks", async () => {
  const h = harness();
  const pending = h.feed.setInterval("1min");
  h.feed.destroy();
  h.feed.destroy();
  h.respond(0);
  h.tick(30_000, 12);
  await pending;
  assert.equal(h.requests[0].signal.aborted, true);
  assert.equal(h.closed(), 1);
  assert.deepEqual(h.frames, [{ interval: "1min", bars: [] }]);
});
