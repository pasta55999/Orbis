/// <reference types="vite/client" />
import "./style.css";
import { CandleStore } from "./candles.ts";
import { createChart } from "./chart.ts";

const duration = 60_000;
const startMs = Date.UTC(2025, 0, 1, 8);
const store = new CandleStore({ provider: "Synthetic", symbol: "BTC/USD", venue: "Example" }, "1min");
let prior = 96_350;
const history = Array.from({ length: 192 }, (_, i) => {
  const open = prior;
  const close = open + 2 + 8 * Math.sin(i / 15) + 18 * Math.sin(i * 1.7) + 11 * Math.cos(i * 2.3);
  prior = close;
  return {
    datetime: new Date(startMs + i * duration).toISOString().slice(0, 19),
    open,
    high: Math.max(open, close) + 5 + 8 * Math.abs(Math.sin(i * 1.1)),
    low: Math.min(open, close) - 5 - 8 * Math.abs(Math.cos(i * 0.9)),
    close,
  };
}).filter((_, i) => i !== 155 && i !== 156);
store.applyHistory(history, startMs + 192 * duration);

const events = new AbortController();
const { signal } = events;
const chart = createChart(document.querySelector<HTMLElement>("#chart")!);
const inspector = document.querySelector<HTMLElement>("#inspection")!;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + " UTC";
chart.onInspect(selection => {
  const bar = selection?.candle;
  inspector.textContent = bar
    ? `${time(bar.startMs)} · O ${number.format(bar.open)} · H ${number.format(bar.high)} · L ${number.format(bar.low)} · C ${number.format(bar.close)}`
    : selection ? `${time(selection.timeMs)} · No candle in this interval` : "Point at or select a candle to inspect it.";
});
chart.setData(store.bars);
document.querySelector("#zoom-out")!.addEventListener("click", () => chart.zoom(1.25), { signal });
document.querySelector("#zoom-in")!.addEventListener("click", () => chart.zoom(0.8), { signal });
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  chart.destroy();
  events.abort();
}, { signal });
