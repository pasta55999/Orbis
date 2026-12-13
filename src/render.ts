import type { Candle } from "./contracts.ts";
import { lowerBound, project } from "./viewport.ts";
import type { Range } from "./viewport.ts";

export interface Plot {
  x: Range;
  y: Range;
}

export interface Frame {
  width: number;
  height: number;
  plot: Plot;
  time: Range;
  price: Range | null;
  candles: readonly Candle[];
  first: number;
  end: number;
  duration: number;
}

const axisTime = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
const timeSteps = [1, 2, 5, 10, 15, 30, 60, 120, 240, 720, 1440].map(n => n * 60_000);

export function paintChart(ctx: CanvasRenderingContext2D, frame: Frame): void {
  const { width, height, plot, time, price, candles, first, end, duration } = frame;
  const { x, y } = plot;
  ctx.clearRect(0, 0, width, height);
  ctx.font = "12px system-ui, sans-serif";
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#1a262f";
  ctx.fillStyle = "#93a5b6";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const latest = candles.at(-1);
  const marker = price && latest && end === candles.length && latest.startMs >= time.from
    ? project(latest.close, price, y) : null;
  if (price) {
    const priceStep = (price.to - price.from) / 5;
    const digits = Math.max(2, Math.min(8, Math.ceil(-Math.log10(priceStep))));
    const axisPrice = new Intl.NumberFormat("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });
    for (let i = 0; i <= 5; i++) {
      const value = price.from + priceStep * i;
      const at = project(value, price, y);
      line(ctx, x.from, at, x.to, at);
      if (marker === null || Math.abs(marker - at) > 17) ctx.fillText(axisPrice.format(value), x.to + 8, at, width - x.to - 9);
    }
  } else {
    ctx.textAlign = "center";
    ctx.fillText("No candles in this view", (x.from + x.to) / 2, (y.from + y.to) / 2);
  }
  line(ctx, x.to, y.to, x.to, y.from);
  line(ctx, x.from, y.from, x.to, y.from);
  ctx.textAlign = "center";
  const spacing = (time.to - time.from) / Math.max(1, Math.floor((x.to - x.from) / 84));
  const step = timeSteps.find(value => value >= spacing) ?? Math.ceil(spacing / 86_400_000) * 86_400_000;
  for (let t = Math.ceil(time.from / step) * step; t < time.to; t += step) {
    const at = project(t, time, x);
    line(ctx, at, y.to, at, y.from + 4);
    ctx.fillText(axisTime.format(t), Math.max(x.from + 17, Math.min(x.to - 17, at)), y.from + 15);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x.from, y.to, x.to - x.from, y.from - y.to);
  ctx.clip();
  const start = Math.max(1, lowerBound(candles, time.from));
  const stop = Math.min(candles.length, lowerBound(candles, time.to) + 1);
  for (let i = start; i < stop; i++) {
    const gapStart = candles[i - 1].startMs + duration;
    const gapEnd = candles[i].startMs;
    if (gapEnd <= gapStart) continue;
    const left = project(gapStart, time, x);
    const right = project(gapEnd, time, x);
    ctx.fillStyle = "#ffb44e18";
    ctx.fillRect(left, y.to, right - left, y.from - y.to);
    ctx.fillStyle = "#ed9050";
    ctx.fillRect(left, y.to, right - left, 3);
  }
  const body = Math.max(1, Math.min(18, (x.to - x.from) * duration / (time.to - time.from) * 0.66));
  for (let i = first; price && i < end; i++) {
    const bar = candles[i];
    const cx = project(bar.startMs + duration / 2, time, x);
    const open = project(bar.open, price, y);
    const close = project(bar.close, price, y);
    ctx.fillStyle = ctx.strokeStyle = bar.close >= bar.open ? "#42d9ac" : "#ff7888";
    line(ctx, cx, project(bar.high, price, y), cx, project(bar.low, price, y));
    ctx.fillRect(cx - body / 2, Math.min(open, close), body, Math.max(1, Math.abs(close - open)));
    ctx.fillStyle = bar.reconciled ? "#28ebaa" : bar.provisional ? "#ffbd56" : "#415263";
    const slot = body / 0.66;
    ctx.fillRect(cx - slot * 0.43, y.to, slot * 0.86, 3);
  }
  ctx.restore();
  if (marker !== null && latest) {
    const at = marker;
    const color = latest.provisional ? "#ffbd56" : "#28ebaa";
    ctx.save();
    ctx.strokeStyle = color + "85";
    ctx.setLineDash([4, 4]);
    line(ctx, x.from, at, x.to, at);
    ctx.fillStyle = color;
    ctx.fillRect(x.to, at - 10, width - x.to, 20);
    ctx.fillStyle = "#071210";
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.fillText(latest.close.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), x.to + 39, at, 72);
    ctx.restore();
  }
}

export function paintCrosshair(ctx: CanvasRenderingContext2D, frame: Frame, point: { x: number; y: number } | null): void {
  ctx.clearRect(0, 0, frame.width, frame.height);
  if (!point) return;
  const { x, y } = frame.plot;
  ctx.strokeStyle = "#a5b8cb";
  ctx.setLineDash([4, 4]);
  line(ctx, point.x, y.to, point.x, y.from);
  line(ctx, x.from, point.y, x.to, point.y);
  ctx.setLineDash([]);
}

function line(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}
