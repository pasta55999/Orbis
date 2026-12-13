export interface Range {
  readonly from: number;
  readonly to: number;
}

export interface Viewport {
  readonly range: Range;
  readonly mode: "follow" | "hold";
}

export function project(value: number, domain: Range, pixels: Range): number {
  return pixels.from + (value - domain.from) / (domain.to - domain.from) * (pixels.to - pixels.from);
}

export function clampRange(range: Range, bounds: Range): Range {
  const span = Math.min(range.to - range.from, bounds.to - bounds.from);
  const from = Math.max(bounds.from, Math.min(range.from, bounds.to - span));
  return { from, to: from + span };
}

export function zoomRange(range: Range, anchor: number, factor: number, minimum: number, bounds: Range): Range {
  const span = range.to - range.from;
  const nextSpan = Math.min(bounds.to - bounds.from, Math.max(minimum, span * factor));
  const from = anchor - (anchor - range.from) / span * nextSpan;
  return clampRange({ from, to: from + nextSpan }, bounds);
}

export function updateViewport(view: Viewport, bounds: Range): Viewport {
  if (view.mode === "hold") return { ...view, range: clampRange(view.range, bounds) };
  return { ...view, range: clampRange({ from: bounds.to - (view.range.to - view.range.from), to: bounds.to }, bounds) };
}

export function lowerBound(bars: readonly { startMs: number }[], time: number): number {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (bars[mid].startMs < time) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function visibleIndices(bars: readonly { startMs: number }[], range: Range, duration: number): [number, number] {
  const first = lowerBound(bars, range.from - duration);
  return [bars[first]?.startMs === range.from - duration ? first + 1 : first, lowerBound(bars, range.to)];
}

export function candleIndex(bars: readonly { startMs: number }[], time: number, duration: number): number {
  const next = lowerBound(bars, time);
  if (bars[next]?.startMs === time) return next;
  return next > 0 && time < bars[next - 1].startMs + duration ? next - 1 : -1;
}

export function priceRange(bars: readonly { low: number; high: number }[], first: number, end: number): Range | null {
  if (first === end) return null;
  let low = Infinity;
  let high = -Infinity;
  for (let i = first; i < end; i++) {
    low = Math.min(low, bars[i].low);
    high = Math.max(high, bars[i].high);
  }
  const padding = (high - low) * 0.08 || Math.max(Math.abs(low) * 0.001, 0.01);
  return { from: low - padding, to: high + padding };
}
