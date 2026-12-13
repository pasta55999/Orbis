import { intervalMs, type Candle } from "./contracts.ts";
import { lowerBound } from "./viewport.ts";

export function marketSnapshot(bars: readonly Candle[]) {
  const last = bars.at(-1);
  if (!last) return null;
  const step = intervalMs[last.interval];
  const start = Math.max(bars[0].startMs, last.startMs - 95 * step);
  const slots = Array.from({ length: 1 + (last.startMs - start) / step }, () => "gap");
  let high = -Infinity;
  let low = Infinity;
  for (const bar of bars) {
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
    if (bar.startMs >= start) {
      slots[(bar.startMs - start) / step] = bar.provisional ? "pending" : bar.reconciled ? "fixed" : "official";
    }
  }
  const gaps = slots.filter(slot => slot === "gap").length;
  const delta = last.close - last.open;
  const percent = last.open === 0 ? null : delta / last.open * 100;
  return { high, low, last, start, slots, gaps, delta, percent };
}

export function sparkline(bars: readonly Candle[]) {
  const last = bars.at(-1);
  if (!last) return { line: "", area: "" };
  const step = intervalMs[last.interval];
  const start = last.startMs - 47 * step;
  const recent = bars.slice(lowerBound(bars, start));
  const prices = recent.map(bar => bar.close);
  const low = Math.min(...prices);
  const range = Math.max(...prices) - low;
  let line = "", area = "", segment = "";
  let firstX = 0, x = 0;
  function finish() {
    line += segment;
    area += `${segment}L${x},44H${firstX}Z`;
  }
  for (const [i, bar] of recent.entries()) {
    if (i && bar.startMs - recent[i - 1].startMs !== step) {
      finish();
      segment = "";
    }
    x = (bar.startMs - start) / step * 180 / 47;
    if (!segment) firstX = x;
    const y = range ? 41 - (bar.close - low) / range * 38 : 22;
    segment += `${segment ? "L" : "M"}${x},${y}`;
  }
  finish();
  return { line, area };
}
