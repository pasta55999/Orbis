import type { Inspection } from "./chart.ts";
import type { Candle, FeedMode, StreamStatus } from "./contracts.ts";
import { marketSnapshot, sparkline } from "./market.ts";

const number = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = new Intl.NumberFormat("en-US", { signDisplay: "exceptZero", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const utc = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const time = (ms: number) => utc(ms).slice(0, 5);
const el = (id: string) => document.getElementById(id)!;
type Tone = "good" | "warn" | "error" | "info";

function text(id: string, value: string, tone?: Tone) {
  const node = el(id);
  if (node.textContent !== value) node.textContent = value;
  if (tone && node.dataset.tone !== tone) node.dataset.tone = tone;
}

export function displayCandle(selection: Inspection | null, latest?: Candle) {
  const bar = selection ? selection.candle : latest;
  text("focus", selection?.pinned ? "Pinned" : selection ? "Hover" : "Latest");
  text("stamp", bar || selection ? `${time(bar?.startMs ?? selection!.timeMs)} UTC` : "");
  text("stage", !bar ? (selection ? "Missing interval" : "Awaiting data")
    : bar.provisional ? "Provisional" : bar.reconciled ? "Reconciled" : "Official",
    !bar || bar.provisional ? "warn" : "good");
  text("note", !bar ? (selection ? "No candle received for this interval" : "Waiting for history")
    : bar.provisional ? `${bar.origin === "quote" ? "Quotes" : bar.origin === "provider" ? "Open REST candle" : "REST + quotes"} · Awaiting official history`
      : bar.reconciled ? `History verified · Values ${bar.valuesChanged ? "corrected" : "unchanged"}` : "REST history · Confirmed");
  const pinned = selection?.pinned;
  const announcement = pinned ? ["stamp", "stage", "note"].map(id => el(id).textContent) : [];
  for (const field of ["open", "high", "low", "close"] as const) {
    const value = bar ? number.format(bar[field]) : "—";
    text(field === "high" || field === "low" ? `bar-${field}` : field, value);
    if (pinned && bar) announcement.push(`${field} ${value}`);
  }
  text("candle-announcement", announcement.join(". "));
}

export function createDashboard(signal: AbortSignal) {
  let bars: readonly Candle[] = [];
  let previousSlots = "";
  let previousStatus: StreamStatus | undefined;
  let dropped = false;
  let paused = false;
  let frame: number | undefined;
  let dirty = false;
  const rows: HTMLLIElement[] = [];
  const log = el("log");
  const trail = el("milestones");

  function drawMarket() {
    const data = marketSnapshot(bars);
    const { line, area } = sparkline(bars);
    el("line").setAttribute("d", line);
    el("area").setAttribute("d", area);
    if (!data) {
      for (const id of ["price", "change", "high", "low", "count"]) text(id, "—");
      for (const id of ["basis", "from", "span", "to", "health-summary"]) text(id, "");
      el("timeline").replaceChildren();
      el("timeline").removeAttribute("aria-label");
      previousSlots = "";
      return;
    }
    const { last, high, low, delta, percent, gaps, start, slots } = data;
    text("price", `$${number.format(last.close)}`);
    text("change", signed.format(delta) + (percent === null ? "" : ` (${signed.format(percent)}%)`), delta < 0 ? "error" : "good");
    text("basis", `vs ${last.interval.replace("min", "m")} open`);
    text("high", number.format(high));
    text("low", number.format(low));
    text("count", bars.length.toLocaleString("en-US"));
    text("from", time(start));
    text("to", time(last.startMs));
    text("span", `Last ${slots.length} intervals · UTC`);
    const pending = slots.filter(value => value === "pending").length;
    const fixed = slots.filter(value => value === "fixed").length;
    const label = `${gaps} missing · ${pending} provisional · ${fixed} reconciled`;
    text("health-summary", label);
    const key = start + slots.join();
    if (key === previousSlots) return;
    previousSlots = key;
    const track = el("timeline");
    track.setAttribute("aria-label", label);
    track.replaceChildren(...slots.map((slot, i) => {
      const mark = document.createElement("i");
      mark.className = slot;
      const ms = start + i * (last.startMs - start) / Math.max(1, slots.length - 1);
      mark.title = `${time(ms)} UTC · ${slot === "pending" ? "Provisional" : slot === "fixed" ? "Reconciled" : slot}`;
      return mark;
    }));
  }

  function schedule() {
    if (frame !== undefined || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (dirty) drawMarket();
      dirty = false;
      if (!paused) log.replaceChildren(...rows);
    });
  }

  function event(label: string, detail: string, tone: Tone = "info", milestone = false, quoteMs?: number) {
    const ms = Date.now();
    const row = document.createElement("li");
    const clock = document.createElement("time");
    clock.textContent = utc(ms);
    clock.title = `Received ${utc(ms)} UTC` + (quoteMs === undefined ? "" : ` · Quote ${utc(quoteMs)} UTC`);
    const name = document.createElement("span");
    name.textContent = label;
    name.dataset.tone = tone;
    const value = document.createElement("b");
    value.textContent = detail;
    row.append(clock, name, value);
    rows.unshift(row);
    if (rows.length > 80) rows.pop();
    if (milestone) {
      const item = document.createElement("li");
      item.dataset.tone = tone;
      item.textContent = `${utc(ms)} ${label}`;
      item.title = detail;
      trail.append(item);
      if (trail.childElementCount > 5) trail.firstElementChild?.remove();
    }
    schedule();
  }

  const pause = el("pause");
  function setPaused(value: boolean) {
    paused = value;
    pause.setAttribute("aria-pressed", String(paused));
    pause.setAttribute("aria-label", paused ? "Resume event list" : "Pause event list");
    pause.querySelector("path")!.setAttribute("d", paused ? "M6 4v16l13-8z" : "M8 5v14m8-14v14");
    if (!paused) log.scrollTop = 0;
    schedule();
  }
  pause.addEventListener("click", () => setPaused(!paused), { signal });
  const expand = el("expand");
  expand.addEventListener("click", () => {
    const active = document.querySelector(".dashboard")!.classList.toggle("expanded");
    expand.setAttribute("aria-pressed", String(active));
    expand.setAttribute("aria-label", active ? "Restore chart" : "Expand chart");
  }, { signal });
  const tickClock = () => text("clock", `${utc(Date.now())} UTC`);
  tickClock();
  const timer = setInterval(tickClock, 1000);
  signal.addEventListener("abort", () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearInterval(timer);
  }, { once: true });
  return {
    event,
    data(next: readonly Candle[]) {
      bars = next;
      dirty = true;
      schedule();
    },
    source(mode: FeedMode, reset: boolean) {
      if (reset) {
        rows.length = 0;
        trail.replaceChildren();
        log.replaceChildren();
        previousStatus = undefined;
        dropped = false;
        setPaused(false);
      }
      const source = mode === "synthetic" ? "Synthetic replay" : "Twelve Data · Binance";
      text("source", source);
    },
    status(mode: FeedMode, status: StreamStatus) {
      const online = status === "subscribed";
      const label = online ? (mode === "live" ? "Live" : "Playing") : status === "offline" ? "Offline" : "Connecting";
      const tone = online ? "good" : status === "offline" ? "error" : "warn";
      text("connection", label, tone);
      if (previousStatus === status) return;
      event(online && dropped ? "Recovered" : label, "WebSocket", tone, true);
      if (status === "offline") dropped = true;
      if (online) dropped = false;
      previousStatus = status;
    },
  };
}
