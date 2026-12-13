import assert from "node:assert/strict";
import test from "node:test";
import { CandleStore } from "../src/candles.ts";
import { candleReceipt, copyCandleReceipt } from "../src/receipt.ts";

test("receipt preserves the pinned candle and held bounds across repair", () => {
  const t = Date.UTC(2025, 0, 1, 11, 12);
  const viewport = { from: t - 600_000, to: t + 60_000 };
  const instrument = { provider: "Synthetic", symbol: "BTC/USD", venue: "Example", extra: "not exported" };
  const store = new CandleStore(instrument, "1min");
  store.applyTick({ timeMs: t, price: 10 });
  const before = JSON.parse(candleReceipt(store.bars[0], viewport, "synthetic"));
  assert.deepEqual(before, {
    version: 1, mode: "synthetic",
    instrument: { provider: "Synthetic", symbol: "BTC/USD", venue: "Example" },
    timeframe: "1min", candleStartUtc: "2025-01-01T11:12:00.000Z",
    viewport: { fromUtc: "2025-01-01T11:02:00.000Z", toUtc: "2025-01-01T11:13:00.000Z" },
    ohlc: { open: 10, high: 10, low: 10, close: 10 },
    provenance: { origin: "quote", provisional: true, reconciled: false, valuesChanged: false },
  });
  store.applyHistory([{ datetime: "2025-01-01 11:12:00", open: 10, high: 15, low: 9, close: 11, volume: 0 }], t + 60_000);
  const after = JSON.parse(candleReceipt(store.bars[0], viewport, "synthetic"));
  assert.equal(after.candleStartUtc, before.candleStartUtc);
  assert.deepEqual(after.viewport, before.viewport);
  assert.deepEqual(after.ohlc, { open: 10, high: 15, low: 9, close: 11, volume: 0 });
  assert.deepEqual(after.provenance, {
    origin: "provider", provisional: false, reconciled: true, valuesChanged: true,
    repairedAtUtc: "2025-01-01T11:13:00.000Z",
  });
});

test("clipboard receives the exact JSON; unavailable and rejected writes request fallback", async () => {
  const json = '{"version":1}';
  let payload = "";
  assert.equal(await copyCandleReceipt(json, { async writeText(value) { payload = value; } }), true);
  assert.equal(payload, json);
  assert.equal(await copyCandleReceipt(json), false);
  assert.equal(await copyCandleReceipt(json, { async writeText() { throw new Error("Denied"); } }), false);
});
