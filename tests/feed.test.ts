import assert from "node:assert/strict";
import test from "node:test";
import { createFeed } from "../src/feed.ts";
import type { Candle, HistorySnapshot, Interval, StreamEvent } from "../src/contracts.ts";

function harness() {
  const requests: { interval: Interval; signal: AbortSignal; repair?: boolean; resolve: (history: HistorySnapshot) => void; reject: (error: Error) => void }[] = [];
  const frames: { interval: Interval; bars: Candle[] }[] = [];
  let subscriptions = 0;
  let closed = 0;
  let emit!: (event: StreamEvent) => void;
  let drop!: () => void;
  const errors: (string | null)[] = [];
  const statuses: string[] = [];
  const events: string[] = [];
  const feed = createFeed({
    onTick(tick, result) { events.push(`${tick.price} ${result}`); },
    onHistory(interval, updated, repair) { events.push(`${interval} ${updated} ${repair ? "repair" : "history"}`); },
    onData(interval, bars) { frames.push({ interval, bars: [...bars] }); },
    onStatus(_mode, status) { statuses.push(status); },
    onHistoryError(error) { errors.push(error); },
  }, {
    fetchHistory(interval, signal, repair) {
      return new Promise((resolve, reject) => requests.push({ interval, signal, repair, resolve, reject }));
    },
    subscribe(receive, onClose) {
      subscriptions++;
      emit = receive;
      drop = onClose;
      return () => { closed++; };
    },
  });
  const t = Date.UTC(2025, 0, 1, 8);
  const tick = (offset: number, price: number) => emit({ type: "tick", tick: { timeMs: t + offset, price } });
  const respond = (index: number, correction = false) => {
    const { interval, resolve } = requests[index];
    resolve({
      mode: "synthetic", instrument: { provider: "Fixture", symbol: "BTC/USD", venue: "Example" },
      interval, asOfMs: t + (correction ? 300_000 : 30_000),
      rows: correction ? [{ datetime: "2025-01-01 08:00:00", open: 10, high: 30, low: 9, close: 15 }]
        : [{ datetime: "2025-01-01 07:45:00", open: 5, high: 7, low: 4, close: 6 }],
    });
  };
  return { feed, requests, frames, tick, respond, errors, statuses, events, drop: () => drop(),
    subscribed: (mode: HistorySnapshot["mode"] = "synthetic") => emit({ type: "status", mode, status: "subscribed" }),
    subscriptions: () => subscriptions, closed: () => closed, t };
}

test("terminal reports each socket tick once, not once per store or buffer replay", async () => {
  const h = harness();
  const first = h.feed.setInterval("1min");
  h.tick(1_000, 12);
  h.respond(0);
  await first;
  const next = h.feed.setInterval("5min");
  h.respond(1);
  await next;
  h.tick(2_000, 14);
  h.tick(2_000, 14);
  assert.deepEqual(h.events, ["12 buffered", "1min 1 history", "5min 1 history", "14 updated", "14 duplicate"]);
  h.feed.destroy();
  h.tick(3_000, 16);
  assert.equal(h.events.length, 5);
});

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

test("a relay mode change replaces cached bars and replays only ticks from the new source", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  const initial = h.feed.setInterval("1min");
  h.subscribed();
  h.respond(0);
  await initial;
  h.tick(30_000, 10);
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed("live");
  assert.equal(h.requests[1].repair, undefined);
  assert.deepEqual(h.frames.at(-1)?.bars, []);
  h.tick(80_000, 20);
  h.requests[1].resolve({
    mode: "live", interval: "1min", instrument: { provider: "Twelve Data", symbol: "BTC/USD", venue: "Binance" },
    asOfMs: h.t, rows: [{ datetime: "2025-01-01 07:59:00", open: 5, high: 7, low: 4, close: 6 }],
  });
  await Promise.resolve();
  const bars = h.frames.at(-1)!.bars;
  assert.equal(bars.some(bar => bar.startMs === h.t), false);
  assert.equal(bars.at(-1)?.close, 20);
  assert(bars.every(bar => bar.instrument.provider === "Twelve Data"));
  h.feed.destroy();
});

test("reconnect backs off, repairs after subscription, and ignores omitted buckets and late ticks", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  const initial = h.feed.setInterval("1min");
  h.respond(0);
  await initial;
  h.subscribed();
  h.tick(30_000, 10);
  h.drop();
  assert.equal(h.statuses.at(-1), "offline");
  context.mock.timers.tick(499);
  assert.equal(h.subscriptions(), 1);
  context.mock.timers.tick(1);
  assert.equal(h.subscriptions(), 2);
  h.drop();
  context.mock.timers.tick(999);
  assert.equal(h.subscriptions(), 2);
  context.mock.timers.tick(1);
  assert.equal(h.subscriptions(), 3);
  assert.equal(h.requests.length, 1);
  h.subscribed();
  assert.deepEqual(h.statuses.slice(-3), ["offline", "connecting", "subscribed"]);
  assert.deepEqual(h.requests.map(({ interval, repair }) => [interval, repair]), [
    ["1min", undefined], ["1min", true],
  ]);
  h.subscribed();
  assert.equal(h.requests.length, 2, "duplicate subscribed status must not request another repair");
  h.tick(125_000, 20);
  h.respond(1, true);
  await Promise.resolve();
  h.tick(45_000, 99);
  const bars = h.frames.at(-1)!.bars;
  assert.equal(bars.find(b => b.startMs === h.t)?.high, 30);
  assert.equal(bars.find(b => b.startMs === h.t)?.valuesChanged, true);
  assert.equal(bars.some(b => b.startMs === h.t + 60_000), false);
  assert.equal(bars.at(-1)?.close, 20);
  h.feed.destroy();
});

test("429 repair does not loop; destroy aborts delayed repair and clears a pending reconnect", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  const initial = h.feed.setInterval("1min");
  h.respond(0);
  await initial;
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed();
  h.requests[1].reject(new Error("History rate limit reached"));
  await Promise.resolve();
  context.mock.timers.tick(60_000);
  assert.equal(h.errors.at(-1), "History rate limit reached");
  assert.equal(h.requests.length, 2);
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed();
  h.drop();
  assert.equal(h.requests[2].signal.aborted, true);
  h.feed.destroy();
  h.respond(2, true);
  context.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(h.subscriptions(), 3);
  assert.equal(h.frames.at(-1)?.bars.length, 1);
});

test("failed initial history retries once per reconnect and cannot update after destroy", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  const initial = h.feed.setInterval("1min");
  h.requests[0].reject(new Error("Relay unavailable"));
  await initial;
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed();
  assert.equal(h.requests.length, 2);
  h.requests[1].reject(new Error("History rate limit reached"));
  await Promise.resolve();
  context.mock.timers.tick(60_000);
  h.subscribed();
  assert.equal(h.requests.length, 2);
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed();
  assert.equal(h.requests.length, 3);
  h.respond(2);
  await Promise.resolve();
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.close, 6);
  const pending = h.feed.setInterval("15min");
  h.requests[3].reject(new Error("Relay unavailable"));
  await pending;
  h.drop();
  context.mock.timers.tick(500);
  h.subscribed();
  assert.equal(h.requests.at(-1)?.interval, "15min");
  assert.equal(h.requests.at(-1)?.repair, undefined);
  const lastFrame = h.frames.at(-1);
  h.feed.destroy();
  assert.equal(h.requests.at(-1)?.signal.aborted, true);
  h.respond(h.requests.length - 1);
  await Promise.resolve();
  assert.equal(h.frames.at(-1), lastFrame);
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

test("a rate-limited first 15m load retries after the budget window without reconnecting", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  h.subscribed();
  const initial = h.feed.setInterval("15min");
  const rateLimited = () => Object.assign(new Error("History rate limit reached"), { status: 429 });
  h.requests[0].reject(rateLimited());
  await initial;
  assert.deepEqual(h.frames.at(-1), { interval: "15min", bars: [] });
  context.mock.timers.tick(59_999);
  assert.equal(h.requests.length, 1);
  context.mock.timers.tick(1);
  assert.deepEqual(h.requests.map(({ interval, repair }) => [interval, repair]), [
    ["15min", undefined], ["15min", undefined],
  ]);
  h.respond(1);
  await Promise.resolve();
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.close, 6);
  assert.equal(h.subscriptions(), 1);
  assert.equal(h.errors.at(-1), null);

  const limited = h.feed.setInterval("5min");
  h.requests[2].reject(rateLimited());
  await limited;
  context.mock.timers.tick(60_000);
  h.requests[3].reject(rateLimited());
  await Promise.resolve();
  context.mock.timers.tick(120_000);
  assert.equal(h.requests.length, 4);

  const pending = h.feed.setInterval("1min");
  h.requests[4].reject(rateLimited());
  await pending;
  await h.feed.setInterval("15min");
  context.mock.timers.tick(60_000);
  assert.equal(h.requests.length, 5);

  const last = h.feed.setInterval("1min");
  h.requests[5].reject(rateLimited());
  await last;
  h.feed.destroy();
  context.mock.timers.tick(60_000);
  assert.equal(h.requests.length, 6);
});

test("healthy rollover coalesces close repair and applies only returned closed bars", async context => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const h = harness();
  const initial = h.feed.setInterval("1min");
  h.respond(0);
  await initial;
  h.subscribed();
  h.tick(30_000, 10);
  h.tick(125_000, 20);
  h.tick(126_000, 21);
  context.mock.timers.tick(2_000);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].repair, true);
  h.requests[1].resolve({
    interval: "1min", mode: "synthetic", instrument: { provider: "Fixture", symbol: "BTC/USD", venue: "Example" },
    asOfMs: h.t + 126_000,
    rows: [{ datetime: "2025-01-01 08:00:00", open: 10, high: 30, low: 9, close: 15 },
      { datetime: "2025-01-01 08:02:00", open: 20, high: 99, low: 19, close: 22 }],
  });
  await Promise.resolve();
  const bars = h.frames.at(-1)!.bars;
  assert.equal(bars.find(b => b.startMs === h.t)?.high, 30);
  assert.equal(bars.find(b => b.startMs === h.t)?.provisional, false);
  assert.equal(bars.some(b => b.startMs === h.t + 60_000), false);
  assert.equal(bars.at(-1)?.high, 21);
  h.tick(185_000, 23);
  context.mock.timers.tick(59_999);
  assert.equal(h.requests.length, 2);
  context.mock.timers.tick(1);
  assert.equal(h.requests.length, 3);
  assert.equal(h.subscriptions(), 1);
  h.feed.destroy();
  assert(h.requests[2].signal.aborted);
});

test("a rollover replayed from buffered quotes queues active-timeframe confirmation", async context => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const h = harness();
  h.subscribed();
  const initial = h.feed.setInterval("1min");
  h.respond(0);
  await initial;
  h.tick(60_000, 10);
  h.tick(305_000, 20);
  const selected = h.feed.setInterval("5min");
  h.respond(1);
  await selected;
  assert.equal(h.frames.at(-1)?.bars.find(bar => bar.startMs === h.t)?.provisional, true);
  h.tick(306_000, 21);
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.close, 21);
  context.mock.timers.tick(1_999);
  assert.equal(h.requests.length, 2);
  context.mock.timers.tick(1);
  assert.deepEqual(h.requests.map(({ interval, repair }) => [interval, repair]), [
    ["1min", undefined], ["5min", undefined], ["5min", true],
  ]);
  h.respond(2, true);
  await Promise.resolve();
  assert.equal(h.frames.at(-1)?.bars.find(bar => bar.startMs === h.t)?.provisional, false);
  assert.equal(h.frames.at(-1)?.bars.at(-1)?.provisional, true);
  h.feed.destroy();
});
