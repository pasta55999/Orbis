/// <reference types="vite/client" />
import "./style.css";
import { createChart } from "./chart.ts";
import type { Interval } from "./contracts.ts";
import { createFeed } from "./feed.ts";

const events = new AbortController();
const { signal } = events;
const container = document.querySelector<HTMLElement>("#chart")!;
const source = document.querySelector<HTMLElement>("#source")!;
const viewStatus = document.querySelector<HTMLElement>("#view-status")!;
const catchUp = document.querySelector<HTMLButtonElement>("#catch-up")!;
const historyError = document.querySelector<HTMLElement>("#history-error")!;
const inspector = document.querySelector<HTMLElement>("#inspection")!;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + " UTC";
const inspectPrompt = "Point at or select a candle to inspect it.";
const intervalButtons = document.querySelectorAll<HTMLButtonElement>("[data-interval]");
let chart: ReturnType<typeof createChart>;

function switchChart(interval: Interval) {
  chart?.destroy();
  inspector.textContent = inspectPrompt;
  chart = createChart(container, interval);
  chart.onInspect(selection => {
    const bar = selection?.candle;
    if (!bar) {
      inspector.textContent = selection ? `${time(selection.timeMs)} · Missing interval (no candle)` : inspectPrompt;
      return;
    }
    const provenance = bar.reconciled ? (bar.valuesChanged ? "Reconciled · Values corrected" : "Reconciled · Values unchanged")
      : bar.origin === "quote" ? "Provisional quotes" : bar.provisional ? "Open REST candle" : "REST history";
    inspector.textContent = `${time(bar.startMs)} · ${provenance} · O ${number.format(bar.open)} · H ${number.format(bar.high)} · L ${number.format(bar.low)} · C ${number.format(bar.close)}`;
  });
  chart.onViewChange(({ held, newBars }) => {
    catchUp.hidden = !held;
    const label = held ? `Held · ${newBars} new ${newBars === 1 ? "bar" : "bars"}` : "Following latest";
    if (viewStatus.textContent !== label) viewStatus.textContent = label;
  });
}

const feed = createFeed({
  onData(_interval, bars) { chart.setData(bars); },
  onStatus(mode, status) {
    const label = mode === "synthetic" ? "Synthetic replay" : "Twelve Data · Binance";
    const connection = status === "subscribed" ? (mode === "live" ? "Live" : "Playing") : status === "offline" ? "Offline" : "Connecting";
    source.textContent = `${label} · ${connection} · UTC`;
  },
  onHistoryError(error) {
    historyError.hidden = !error;
    historyError.textContent = error ?? "";
  },
});

function selectInterval(interval: Interval) {
  for (const button of intervalButtons) button.setAttribute("aria-pressed", String(button.dataset.interval === interval));
  switchChart(interval);
  void feed.setInterval(interval);
}

selectInterval("1min");
for (const button of intervalButtons) {
  button.addEventListener("click", () => selectInterval(button.dataset.interval as Interval), { signal });
}
catchUp.addEventListener("click", () => chart.returnToLive(), { signal });
document.querySelector("#zoom-out")!.addEventListener("click", () => chart.zoom(1.25), { signal });
document.querySelector("#zoom-in")!.addEventListener("click", () => chart.zoom(0.8), { signal });
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  feed.destroy();
  chart.destroy();
  events.abort();
}, { signal });
