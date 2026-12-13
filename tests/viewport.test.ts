import assert from "node:assert/strict";
import { test } from "node:test";
import { candleIndex, clampRange, priceRange, project, updateViewport, visibleIndices, zoomRange } from "../src/viewport.ts";

test("time and reversed price transforms round-trip within one CSS pixel", () => {
  for (const [domain, pixels, value] of [
    [{ from: 1_735_689_600_000, to: 1_735_693_200_000 }, { from: 0, to: 820 }, 1_735_690_500_000],
    [{ from: 95, to: 120 }, { from: 420, to: 0 }, 111],
  ] as const) {
    const pixel = project(value, domain, pixels);
    assert.ok(Math.abs(project(project(pixel, pixels, domain), domain, pixels) - pixel) < 1);
  }
});

test("zoom preserves the pointer anchor unless bounds clamp it; pan clamps both edges", () => {
  const bounds = { from: 0, to: 100 };
  const view = { from: 20, to: 80 };
  const zoomed = zoomRange(view, 35, 0.5, 10, bounds);
  assert.deepEqual(zoomed, { from: 27.5, to: 57.5 });
  assert.equal(project(35, zoomed, { from: 0, to: 100 }), 25);
  assert.deepEqual(zoomRange(view, 20, 0.01, 10, bounds), { from: 20, to: 30 });
  assert.deepEqual(clampRange({ from: -10, to: 30 }, bounds), { from: 0, to: 40 });
  assert.deepEqual(clampRange({ from: 80, to: 120 }, bounds), { from: 60, to: 100 });
});

test("follow tracks the latest bound but a held range stays anchored during append", () => {
  const range = { from: 40, to: 100 };
  const bounds = { from: 0, to: 120 };
  assert.deepEqual(updateViewport({ range, mode: "follow" }, bounds).range, { from: 60, to: 120 });
  assert.deepEqual(updateViewport({ range, mode: "hold" }, bounds).range, range);
  assert.deepEqual(updateViewport({ range, mode: "hold" }, { from: 50, to: 120 }).range, { from: 50, to: 110 });
});

test("visible candles use half-open buckets; gaps do not snap to a candle", () => {
  const bars = [{ startMs: 0, low: 10, high: 10 }, { startMs: 20, low: 11, high: 12 }, { startMs: 30, low: 1, high: 99 }];
  assert.deepEqual(visibleIndices(bars, { from: 9, to: 30 }, 10), [0, 2]);
  assert.deepEqual(visibleIndices(bars, { from: 10, to: 20 }, 10), [1, 1]);
  assert.equal(candleIndex(bars, 10, 10), -1);
  assert.equal(candleIndex(bars, 20, 10), 1);
  assert.deepEqual(priceRange(bars, 0, 2), { from: 9.84, to: 12.16 });
  assert.deepEqual(priceRange(bars, 0, 1), { from: 9.99, to: 10.01 });
  assert.equal(priceRange(bars, 1, 1), null);
});
