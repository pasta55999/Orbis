/// <reference types="vite/client" />
import "./style.css";
import { createChart, type Inspection } from "./chart.ts";
import type { Candle, FeedMode, Interval } from "./contracts.ts";
import { createFeed } from "./feed.ts";
import { createLifecycleRecorder } from "./lifecycle.ts";
import { candleReceipt, copyCandleReceipt } from "./receipt.ts";

const events = new AbortController();
const { signal } = events;
const container = document.querySelector<HTMLElement>("#chart")!;
const source = document.querySelector<HTMLElement>("#source")!;
const viewStatus = document.querySelector<HTMLElement>("#view-status")!;
const catchUp = document.querySelector<HTMLButtonElement>("#catch-up")!;
const historyError = document.querySelector<HTMLElement>("#history-error")!;
const inspector = document.querySelector<HTMLElement>("#inspection")!;
const lifecycle = createLifecycleRecorder();
const lifecyclePanel = document.querySelector<HTMLElement>("#lifecycle")!;
const lifecycleNote = document.querySelector<HTMLElement>("#lifecycle-note")!;
const lifecycleTrack = document.querySelector<HTMLOListElement>("#lifecycle-track")!;
const lifecycleValues = document.querySelector<HTMLDListElement>("#lifecycle-values")!;
const copyReceipt = document.querySelector<HTMLButtonElement>("#copy-receipt")!;
const receiptStatus = document.querySelector<HTMLElement>("#receipt-status")!;
const receiptFallback = document.querySelector<HTMLTextAreaElement>("#receipt-fallback")!;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16) + " UTC";
const inspectPrompt = "Point at or select a candle to inspect it.";
const intervalButtons = document.querySelectorAll<HTMLButtonElement>("[data-interval]");
let chart: ReturnType<typeof createChart>;
let receiptCandle: Candle | null = null;
let feedMode: FeedMode | undefined;
let copyVersion = 0;

function updateReceipt(bar: Candle | null) {
  const authorized = feedMode === "synthetic" && bar?.instrument.provider === "Synthetic";
  receiptCandle = authorized ? bar : null;
  copyReceipt.disabled = !receiptCandle;
  copyVersion++;
  receiptStatus.textContent = "";
  receiptFallback.value = "";
  receiptFallback.hidden = true;
}

function updateLifecycle(selection: Inspection | null) {
  lifecyclePanel.hidden = !selection?.pinned;
  if (!selection?.pinned) return;
  const bar = selection.candle;
  const observed = bar ? lifecycle.inspect(bar.interval, bar.startMs) : undefined;
  const loadedOfficial = observed?.firstWasOfficial && observed.stages.length === 1 && !observed.shortened;
  lifecycleNote.textContent = !bar ? "No candle received for this interval"
    : loadedOfficial ? "Official on load — no earlier state observed"
      : observed?.shortened ? "Showing recent observations only"
        : "";
  lifecycleNote.hidden = !lifecycleNote.textContent;
  lifecycleTrack.hidden = !observed;
  if (observed) {
    lifecycleTrack.replaceChildren(...observed.stages.map(stage => {
      const item = document.createElement("li");
      item.textContent = stage;
      return item;
    }));
  }
  const comparison = observed?.comparison;
  lifecycleValues.hidden = !comparison;
  if (comparison) {
    lifecycleValues.replaceChildren(...(["open", "high", "low", "close"] as const).map(field => {
      const { before, after } = comparison;
      const row = document.createElement("div");
      const label = document.createElement("dt");
      const value = document.createElement("dd");
      label.textContent = field;
      const changed = before[field] !== after[field];
      const from = number.format(before[field]);
      const to = number.format(after[field]);
      value.textContent = changed && from === to
        ? `${before[field]} → ${after[field]}` : `${from} → ${to}`;
      if (changed) value.className = "lifecycle-changed";
      row.append(label, value);
      return row;
    }));
  }
}

function switchChart(interval: Interval) {
  chart?.destroy();
  updateReceipt(null);
  updateLifecycle(null);
  inspector.textContent = inspectPrompt;
  chart = createChart(container, interval);
  chart.onInspect(selection => {
    const bar = selection?.candle;
    updateReceipt(selection?.pinned ? bar ?? null : null);
    updateLifecycle(selection);
    if (!bar) {
      inspector.textContent = selection ? `${time(selection.timeMs)} · Missing interval (no candle)` : inspectPrompt;
      return;
    }
    const provenance = bar.reconciled ? (bar.valuesChanged ? "Reconciled · Values corrected" : "Reconciled · Values unchanged")
      : bar.origin === "provider+quote" ? "Provisional REST + quotes"
        : bar.origin === "quote" ? "Provisional quotes" : bar.provisional ? "Open REST candle" : "REST history";
    inspector.textContent = `${time(bar.startMs)} · ${provenance} · O ${number.format(bar.open)} · H ${number.format(bar.high)} · L ${number.format(bar.low)} · C ${number.format(bar.close)}`;
  });
  chart.onViewChange(({ held, newBars }) => {
    catchUp.hidden = !held;
    const label = held ? `Held · ${newBars} new ${newBars === 1 ? "bar" : "bars"}` : "Following latest";
    if (viewStatus.textContent !== label) viewStatus.textContent = label;
  });
}

function startFeed(onSubscribed?: () => void) {
  return createFeed({
    onData(interval, bars) {
      lifecycle.observe(interval, bars);
      chart.setData(bars);
    },
    onStatus(mode, status) {
      lifecycle.setSource(mode);
      if (feedMode !== mode) {
        updateLifecycle(null);
        feedMode = mode;
        updateReceipt(null);
      }
      const label = mode === "synthetic" ? "Synthetic replay" : "Twelve Data · Binance";
      const connection = status === "subscribed" ? (mode === "live" ? "Live" : "Playing") : status === "offline" ? "Offline" : "Connecting";
      source.textContent = `${label} · ${connection} · UTC`;
      if (status === "subscribed") onSubscribed?.();
    },
    onHistoryError(error) {
      historyError.hidden = !error;
      historyError.textContent = error ?? "";
    },
  });
}

let feed: ReturnType<typeof startFeed>;

function selectInterval(interval: Interval) {
  for (const button of intervalButtons) button.setAttribute("aria-pressed", String(button.dataset.interval === interval));
  switchChart(interval);
  void feed.setInterval(interval);
}

for (const button of intervalButtons) {
  button.addEventListener("click", () => selectInterval(button.dataset.interval as Interval), { signal });
}
catchUp.addEventListener("click", () => chart.returnToLive(), { signal });
copyReceipt.addEventListener("click", async () => {
  const range = chart.getViewportRange();
  if (!receiptCandle || !range || feedMode !== "synthetic") return;
  const json = candleReceipt(receiptCandle, range, feedMode);
  const version = ++copyVersion;
  const copied = await copyCandleReceipt(json, navigator.clipboard);
  if (signal.aborted || copyVersion !== version) return;
  receiptFallback.hidden = copied;
  receiptFallback.value = copied ? "" : json;
  receiptStatus.textContent = copied ? "Candle receipt copied." : "Clipboard unavailable. Copy the selected JSON.";
  if (!copied) {
    receiptFallback.focus();
    receiptFallback.select();
  }
}, { signal });
document.querySelector("#zoom-out")!.addEventListener("click", () => chart.zoom(1.25), { signal });
document.querySelector("#zoom-in")!.addEventListener("click", () => chart.zoom(0.8), { signal });
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  feed?.destroy();
  chart?.destroy();
  lifecycle.reset();
  events.abort();
}, { signal });

async function start() {
  if (new URLSearchParams(location.search).get("smoke") === "cycles") {
    for (let i = 0; i < 20 && !signal.aborted; i++) {
      const connected = new Promise<void>(resolve => { feed = startFeed(resolve); });
      selectInterval("1min");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finish!: () => void;
      try {
        await Promise.race([connected, new Promise<void>((resolve, reject) => {
          finish = resolve;
          signal.addEventListener("abort", finish, { once: true });
          timer = setTimeout(() => reject(new Error("Lifecycle smoke: subscription timed out")), 5_000);
        })]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        feed.destroy();
        chart.destroy();
        lifecycle.reset();
      }
    }
    if (signal.aborted) return;
    container.dataset.smokeCycles = "20";
  }
  feed = startFeed();
  selectInterval("1min");
}

void start().catch(error => {
  historyError.hidden = false;
  historyError.textContent = String(error);
});
