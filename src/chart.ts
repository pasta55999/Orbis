import { intervalMs } from "./contracts.ts";
import type { Candle, Interval } from "./contracts.ts";
import { paintChart, paintCrosshair } from "./render.ts";
import type { Frame, Plot } from "./render.ts";
import { candleIndex, clampRange, lowerBound, priceRange, project, updateViewport, visibleIndices, zoomRange } from "./viewport.ts";
import type { Range, Viewport } from "./viewport.ts";

export interface Inspection {
  readonly timeMs: number;
  readonly candle: Candle | null;
  readonly pinned: boolean;
}

export function createChart(container: HTMLElement, interval: Interval = "1min") {
  const base = document.createElement("canvas");
  const overlay = document.createElement("canvas");
  base.setAttribute("aria-hidden", "true");
  overlay.tabIndex = 0;
  overlay.setAttribute("aria-label", "Candlestick plot. Use left and right arrows to inspect candles.");
  container.append(base, overlay);
  const ctx = base.getContext("2d");
  const over = overlay.getContext("2d");
  if (!ctx || !over) {
    base.remove();
    overlay.remove();
    throw new Error("Canvas 2D is unavailable");
  }

  const events = new AbortController();
  const { signal } = events;
  const inspectListeners = new Set<(inspection: Inspection | null) => void>();
  const viewListeners = new Set<(state: { held: boolean; newBars: number }) => void>();
  const duration = intervalMs[interval];
  let candles: readonly Candle[] = [];
  let view: Viewport | null = null;
  let heldAt: number | null = null;
  let inspection: Inspection | null = null;
  let point: { x: number; y: number } | null = null;
  let drag: { id: number; x: number; from: Range | null; moved: boolean } | null = null;
  let pinned = false;
  let width = 0;
  let height = 0;
  let dpr = 0;
  let frame: Frame | null = null;
  let frameId: number | null = null;
  let dirty = true;
  let destroyed = false;

  function layout(): Plot {
    return { x: { from: 10, to: Math.max(11, width - 78) }, y: { from: Math.max(17, height - 30), to: 16 } };
  }

  function bounds(): Range {
    return { from: candles[0].startMs, to: candles[candles.length - 1].startMs + duration };
  }

  function schedule(redraw = false) {
    if (destroyed) return;
    dirty ||= redraw;
    if (frameId !== null) return;
    frameId = requestAnimationFrame(() => {
      frameId = null;
      if (destroyed || !width || !height) return;
      if (dirty) {
        frame = null;
        if (view) {
          const [first, end] = visibleIndices(candles, view.range, duration);
          frame = { width, height, plot: layout(), time: view.range, price: priceRange(candles, first, end), candles, first, end, duration };
          paintChart(ctx!, frame);
        } else {
          ctx!.clearRect(0, 0, width, height);
        }
        dirty = false;
      }
      if (!frame) {
        over!.clearRect(0, 0, width, height);
        return;
      }
      let crosshair = null;
      if (inspection) {
        const { time, plot, price } = frame;
        const at = inspection.candle ? inspection.candle.startMs + duration / 2 : inspection.timeMs;
        const x = project(at, time, plot.x);
        let y = point?.y ?? (price && inspection.candle ? project(inspection.candle.close, price, plot.y) : (plot.y.from + plot.y.to) / 2);
        y = Math.max(plot.y.to, Math.min(plot.y.from, y));
        if (x >= plot.x.from && x <= plot.x.to) crosshair = { x, y };
      }
      paintCrosshair(over!, frame, crosshair);
    });
  }

  function resize() {
    if (destroyed) return;
    const nextWidth = container.clientWidth;
    const nextHeight = container.clientHeight;
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (width === nextWidth && height === nextHeight && dpr === nextDpr) return;
    width = nextWidth;
    height = nextHeight;
    dpr = nextDpr;
    for (const canvas of [base, overlay]) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    over!.setTransform(dpr, 0, 0, dpr, 0, 0);
    schedule(true);
  }

  function inspect(timeMs: number | null) {
    const next = timeMs === null ? null : { timeMs, candle: candles[candleIndex(candles, timeMs, duration)] ?? null, pinned };
    if (inspection?.timeMs !== next?.timeMs || inspection?.candle !== next?.candle || inspection?.pinned !== next?.pinned) {
      inspection = next;
      for (const listener of inspectListeners) listener(next);
    }
    schedule();
  }

  function pointer(event: MouseEvent) {
    const rect = overlay.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function timeAt(x: number) {
    const axis = layout().x;
    return project(Math.max(axis.from, Math.min(axis.to, x)), axis, view!.range);
  }

  function inPlot({ x, y }: { x: number; y: number }) {
    const plot = layout();
    return x >= plot.x.from && x < plot.x.to && y >= plot.y.to && y <= plot.y.from;
  }

  function move(range: Range) {
    if (!view) return;
    if (view.mode === "follow") heldAt = candles.at(-1)?.startMs ?? null;
    view = { range, mode: "hold" };
    if (!pinned) inspect(point && inPlot(point) ? timeAt(point.x) : null);
    notifyView();
    schedule(true);
  }

  function notifyView() {
    const state = {
      held: heldAt !== null,
      newBars: heldAt === null ? 0 : candles.length - lowerBound(candles, heldAt + duration),
    };
    for (const listener of viewListeners) listener(state);
  }

  function zoom(factor: number, x?: number) {
    if (destroyed || !view || !Number.isFinite(factor) || factor <= 0) return;
    const { range } = view;
    const anchor = x === undefined ? (range.from + range.to) / 2 : timeAt(x);
    const maximum = Math.max(12, Math.floor((layout().x.to - layout().x.from) / 2)) * duration;
    const capped = Math.min(factor, maximum / (range.to - range.from));
    move(zoomRange(range, anchor, capped, 12 * duration, bounds()));
  }

  overlay.addEventListener("wheel", event => {
    const at = pointer(event);
    if (!view || !inPlot(at) || event.deltaY === 0) return;
    event.preventDefault();
    point = at;
    zoom(event.deltaY < 0 ? 0.8 : 1.25, at.x);
  }, { passive: false, signal });

  overlay.addEventListener("pointerdown", event => {
    const at = pointer(event);
    if (!view || drag || event.button !== 0 || !inPlot(at)) return;
    overlay.focus({ preventScroll: true });
    overlay.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: at.x, from: view.range, moved: false };
  }, { signal });

  overlay.addEventListener("pointermove", event => {
    const at = pointer(event);
    if (drag && drag.id !== event.pointerId) return;
    if (drag?.from) {
      const dx = at.x - drag.x;
      drag.moved ||= Math.abs(dx) >= 4;
      if (drag.moved) {
        pinned = false;
        point = null;
        const axis = layout().x;
        const shift = -dx * (drag.from.to - drag.from.from) / (axis.to - axis.from);
        move(clampRange({ from: drag.from.from + shift, to: drag.from.to + shift }, bounds()));
      }
    } else if (!pinned && view) {
      point = at;
      inspect(inPlot(at) ? timeAt(at.x) : null);
    }
  }, { signal });

  overlay.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    const at = pointer(event);
    if (!drag.moved && view && inPlot(at)) {
      pinned = true;
      point = null;
      inspect(timeAt(at.x));
    }
    drag = null;
  }, { signal });

  function cancelDrag(event: PointerEvent) {
    if (drag?.id === event.pointerId) drag = null;
  }
  overlay.addEventListener("pointercancel", cancelDrag, { signal });
  overlay.addEventListener("lostpointercapture", cancelDrag, { signal });
  overlay.addEventListener("pointerleave", () => {
    if (!pinned && !drag) {
      point = null;
      inspect(null);
    }
  }, { signal });

  overlay.addEventListener("keydown", event => {
    if (event.key === "Escape" && pinned) {
      pinned = false;
      point = null;
      inspect(null);
      return;
    }
    if (!view || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const [first, end] = visibleIndices(candles, view.range, duration);
    if (first === end) return;
    event.preventDefault();
    const previous = inspection ? lowerBound(candles, inspection.candle?.startMs ?? inspection.timeMs) : end;
    const step = event.key === "ArrowLeft" ? -1 : 1;
    const delta = inspection && !inspection.candle && step === 1 ? 0 : step;
    const bar = candles[Math.max(first, Math.min(end - 1, previous + delta))];
    pinned = true;
    point = null;
    inspect(bar.startMs);
  }, { signal });

  const observer = new ResizeObserver(resize);
  observer.observe(container);
  window.addEventListener("resize", resize, { signal });
  resize();

  return {
    setData(data: readonly Candle[]) {
      if (destroyed) return;
      // The candle store provides sorted, unique bars for this interval.
      candles = data;
      if (!candles.length) {
        view = null;
        heldAt = null;
        drag = null;
        pinned = false;
        point = null;
        inspect(null);
      } else {
        const domain = bounds();
        view = updateViewport(view ?? { range: { from: domain.to - 64 * duration, to: domain.to }, mode: "follow" }, domain);
        inspect(pinned && inspection ? inspection.timeMs : point && inPlot(point) ? timeAt(point.x) : null);
      }
      notifyView();
      schedule(true);
    },
    zoom,
    getViewportRange(): Range | null {
      return view ? { ...view.range } : null;
    },
    returnToLive() {
      if (destroyed || !view || heldAt === null) return;
      view = updateViewport({ ...view, mode: "follow" }, bounds());
      heldAt = null;
      pinned = false;
      point = null;
      inspect(null);
      notifyView();
      schedule(true);
    },
    onViewChange(listener: (state: { held: boolean; newBars: number }) => void) {
      if (!destroyed) viewListeners.add(listener);
      return () => viewListeners.delete(listener);
    },
    onInspect(listener: (inspection: Inspection | null) => void) {
      if (!destroyed) inspectListeners.add(listener);
      return () => inspectListeners.delete(listener);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
      observer.disconnect();
      events.abort();
      inspectListeners.clear();
      viewListeners.clear();
      candles = [];
      view = frame = inspection = point = drag = null;
      for (const canvas of [base, overlay]) {
        canvas.width = canvas.height = 0;
        canvas.remove();
      }
    },
  };
}
