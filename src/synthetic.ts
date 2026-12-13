import { intervalMs } from "./contracts.ts";
import type { HistorySnapshot, Interval, StreamEvent } from "./contracts.ts";
import type { Transport } from "./feed.ts";

const instrument = { provider: "Synthetic", symbol: "BTC/USD", venue: "Example" } as const;
const repairBars = 32;
const fixtureStart = Date.UTC(2025, 0, 1, 8);
const fixtureEdge = fixtureStart + 192 * intervalMs["1min"];

export function createSyntheticTransport(): Transport {
  let elapsed = 0;

  function history(interval: Interval, repair: boolean, smoke: string | null): HistorySnapshot {
    const duration = intervalMs[interval];
    const asOfMs = fixtureEdge + Math.max(elapsed, smoke === "repair" && repair ? intervalMs["1min"] : 0);
    const end = Math.floor(fixtureEdge / duration) * duration;
    let previous = 96_350;
    const gapStart = smoke === "repair" || smoke === "confirm" ? 165 : 155;
    const rows = Array.from({ length: 192 }, (_, i) => {
      const open = previous;
      const close = open + 2 + 8 * Math.sin(i / 15) + 18 * Math.sin(i * 1.7) + 11 * Math.cos(i * 2.3);
      previous = close;
      return {
        datetime: new Date(end - (192 - i) * duration).toISOString().slice(0, 19),
        open,
        close,
        high: Math.max(open, close) + 13,
        low: Math.min(open, close) - 13,
      };
    }).filter((_, i) => (!repair || i >= 192 - (repairBars - 1)) && i !== gapStart && i !== gapStart + 1);
    if (repair && interval === "1min" && (smoke === "repair" || (smoke === "confirm" && asOfMs >= fixtureEdge + duration))) {
      rows.push({
        datetime: new Date(fixtureEdge).toISOString().slice(0, 19),
        open: 96_745,
        high: 96_875,
        low: 96_720,
        close: 96_780,
      });
    }
    return { instrument, mode: "synthetic", interval, asOfMs, rows };
  }

  return {
    async fetchHistory(interval, signal, repair = false) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const smoke = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("smoke");
      return history(interval, repair, smoke);
    },
    subscribe(receive, onClose, initial) {
      const smoke = initial && typeof location !== "undefined" && new URLSearchParams(location.search).get("smoke") === "repair";
      if (smoke) elapsed = 0;
      let closed = false;
      const startTimer = setTimeout(() => {
        if (!closed) receive({ type: "status", mode: "synthetic", status: "subscribed" } satisfies StreamEvent);
      }, 0);
      const tickTimer = setInterval(() => {
        if (closed) return;
        elapsed += 15_000;
        receive({
          type: "tick",
          tick: {
            timeMs: fixtureEdge + elapsed,
            price: 96_730 + 20 * Math.sin(elapsed / 40_000) + 12 * Math.cos(elapsed / 80_000),
          },
        });
      }, 400);
      const disconnectTimer = smoke
        ? setTimeout(() => {
            if (closed) return;
            closed = true;
            clearTimeout(startTimer);
            clearInterval(tickTimer);
            onClose();
          }, 2800)
        : undefined;
      return () => {
        closed = true;
        clearTimeout(startTimer);
        clearInterval(tickTimer);
        clearTimeout(disconnectTimer);
      };
    },
  };
}
