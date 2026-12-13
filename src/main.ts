/// <reference types="vite/client" />
import "./style.css";
import { createChart, type Inspection } from "./chart.ts";
import { createDashboard, displayCandle } from "./dashboard.ts";
import { marketSnapshot } from "./market.ts";
import type { Candle, FeedMode, Interval } from "./contracts.ts";
import { createFeed } from "./feed.ts";
import { createLifecycleRecorder } from "./lifecycle.ts";
import { candleReceipt, copyCandleReceipt } from "./receipt.ts";

const events = new AbortController();
const { signal } = events;
const container = document.querySelector<HTMLElement>("#chart")!;
const dashboard = createDashboard(signal);
const viewStatus = document.querySelector<HTMLElement>("#view-status")!;
const catchUp = document.querySelector<HTMLButtonElement>("#catch-up")!;
const historyError = document.querySelector<HTMLElement>("#history-error")!;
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
const intervalButtons = document.querySelectorAll<HTMLButtonElement>("[data-interval]");
let chart: ReturnType<typeof createChart>;
let receiptCandle: Candle | null = null;
let feedMode: FeedMode | undefined;
let copyVersion = 0;
let latest: Candle | undefined;
let inspecting = false;
let historyChanged = false;
let lastLength = 0;
let lastGaps = 0;
let reconciled = new Set<Candle>();

function updateReceipt(bar: Candle | null) {
  const authorized = feedMode === "synthetic" && bar?.instrument.provider === "Synthetic";
  receiptCandle = authorized ? bar : null;
  copyReceipt.disabled = !receiptCandle;
  copyVersion++;
  receiptStatus.textContent = feedMode === "live" ? "Receipts are available in synthetic replay only."
    : authorized ? "" : "Pin a candle to copy its receipt.";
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
  latest = undefined;
  inspecting = false;
  lastLength = lastGaps = 0;
  reconciled.clear();
  historyChanged = false;
  updateReceipt(null);
  updateLifecycle(null);
  displayCandle(null);
  chart = createChart(container, interval);
  chart.onInspect(selection => {
    const bar = selection?.candle;
    updateReceipt(selection?.pinned ? bar ?? null : null);
    updateLifecycle(selection);
    inspecting = !!selection;
    displayCandle(selection, latest);
  });
  chart.onViewChange(({ held, newBars }) => {
    if (catchUp.hidden === held) dashboard.event(held ? "View held" : "Following", interval);
    catchUp.hidden = !held;
    const label = held ? `Held · ${newBars} new ${newBars === 1 ? "bar" : "bars"}` : "Following latest";
    if (viewStatus.textContent !== label) viewStatus.textContent = label;
  });
}

function setSource(mode: FeedMode) {
  if (feedMode === mode) return;
  lifecycle.setSource(mode);
  dashboard.source(mode, feedMode !== undefined);
  if (feedMode !== undefined) {
    updateLifecycle(null);
    latest = undefined;
    reconciled.clear();
    lastGaps = lastLength = 0;
  }
  feedMode = mode;
  updateReceipt(null);
}

function startFeed(onSubscribed?: () => void) {
  return createFeed({
    onTick(tick, result) {
      const label = result === "updated" ? "Price update" : `Tick · ${result}`;
      dashboard.event(label, `$${number.format(tick.price)}`, result === "updated" ? "good" : "warn", false, tick.timeMs);
    },
    onHistory(interval, updated, repair, mode) {
      setSource(mode);
      historyChanged = updated > 0;
      dashboard.event(repair ? "History check" : "History loaded", `${updated} ${interval} ${updated === 1 ? "bar" : "bars"}`, "info");
    },
    onData(interval, bars) {
      const next = bars.at(-1);
      if (!next || !latest || historyChanged || bars.length !== lastLength || next.startMs !== latest.startMs) {
        const gaps = marketSnapshot(bars)?.gaps ?? 0;
        // A cached timeframe establishes the baseline without a fresh history event.
        if ((historyChanged || latest) && gaps > lastGaps) {
          dashboard.event("Gap detected", `${gaps} missing`, "warn", true);
        }
        lastGaps = gaps;
        lastLength = bars.length;
        if (historyChanged || !latest || !next) {
          const fixed = bars.filter(bar => bar.reconciled);
          if (historyChanged && latest) {
            for (const bar of fixed) {
              if (!reconciled.has(bar)) dashboard.event("Reconciled", time(bar.startMs), "good", true);
            }
          }
          reconciled = new Set(fixed);
        }
        if (latest && next && next.startMs > latest.startMs) {
          dashboard.event(next.provisional ? "Provisional" : "Official", time(next.startMs), next.provisional ? "warn" : "good");
        }
      }
      historyChanged = false;
      latest = next;
      lifecycle.observe(interval, bars);
      chart.setData(bars);
      dashboard.data(bars);
      if (!inspecting) displayCandle(null, latest);
    },
    onStatus(mode, status) {
      setSource(mode);
      dashboard.status(mode, status);
      if (status === "subscribed") onSubscribed?.();
    },
    onHistoryError(error) {
      if (error) dashboard.event("History error", error, "error", true);
      historyError.hidden = !error;
      historyError.textContent = error ?? "";
    },
  });
}

let feed: ReturnType<typeof startFeed>;

function selectInterval(interval: Interval) {
  for (const button of intervalButtons) button.setAttribute("aria-pressed", String(button.dataset.interval === interval));
  switchChart(interval);
  dashboard.event("Timeframe", interval);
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
