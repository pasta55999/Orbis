import { CandleStore } from "./candles.ts";
import { intervalMs } from "./contracts.ts";
import type { Candle, FeedMode, HistorySnapshot, Interval, PriceTick, StreamEvent, StreamStatus } from "./contracts.ts";
import { createSyntheticTransport } from "./synthetic.ts";

declare const __ORBIS_STATIC_DEMO__: boolean | undefined;

interface FeedCallbacks {
  onTick?(tick: PriceTick, result: ReturnType<CandleStore["applyTick"]> | "buffered"): void;
  onHistory?(interval: Interval, updated: number, repair: boolean, mode: FeedMode): void;
  onData(interval: Interval, candles: readonly Candle[]): void;
  onStatus(mode: FeedMode, status: StreamStatus): void;
  onHistoryError(error: string | null): void;
}

export interface Transport {
  fetchHistory(interval: Interval, signal: AbortSignal, repair?: boolean): Promise<HistorySnapshot>;
  subscribe(receive: (event: StreamEvent) => void, onClose: () => void, initial?: boolean): () => void;
}

const browserTransport: Transport = {
  async fetchHistory(interval, signal, repair) {
    const smoke = new URLSearchParams(location.search).get("smoke");
    const fixture = smoke === "repair" || smoke === "confirm" ? `&smoke=${smoke}` : "";
    const response = await fetch(`/api/history?interval=${interval}${repair ? "&repair=1" : ""}${fixture}`, { signal });
    if (!response.ok) {
      throw Object.assign(new Error(response.status === 429 ? "History rate limit reached" : "History is unavailable"),
        { status: response.status });
    }
    return await response.json() as HistorySnapshot;
  },
  subscribe(receive, onClose, initial) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const smoke = initial && new URLSearchParams(location.search).get("smoke") === "repair";
    const socket = new WebSocket(`${protocol}//${location.host}/api/stream${smoke ? "?smoke=repair" : ""}`);
    const events = new AbortController();
    socket.addEventListener("message", event => receive(JSON.parse(event.data) as StreamEvent), { signal: events.signal });
    socket.addEventListener("close", onClose, { signal: events.signal });
    return () => {
      events.abort();
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    };
  },
};

function defaultTransport(): Transport {
  return typeof __ORBIS_STATIC_DEMO__ !== "undefined" && __ORBIS_STATIC_DEMO__
    ? createSyntheticTransport()
    : browserTransport;
}

export function createFeed(callbacks: FeedCallbacks, transport: Transport = defaultTransport()) {
  const stores = new Map<Interval, CandleStore>();
  const repairs = new Map<Interval, AbortController>();
  const buffered: PriceTick[] = [];
  const bufferLimit = 65_536;
  let active: Interval = "1min";
  let loading: AbortController | undefined;
  let mode: FeedMode | undefined;
  let selected = false;
  let destroyed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let historyRetry: ReturnType<typeof setTimeout> | undefined;
  let close: (() => void) | undefined;
  let attempt = 0;
  let connection = 0;
  let subscribed = false;
  let confirmation: ReturnType<typeof setTimeout> | undefined;
  let nextConfirmationAt = 0;

  async function repair(interval: Interval, store: CandleStore, closedOnly = false) {
    if (repairs.has(interval)) return;
    const request = new AbortController();
    repairs.set(interval, request);
    try {
      const data = await transport.fetchHistory(interval, request.signal, true);
      if (request.signal.aborted) return;
      if (data.interval !== interval || (mode !== undefined && data.mode !== mode) || data.instrument.provider !== store.instrument.provider ||
          data.instrument.symbol !== store.instrument.symbol || data.instrument.venue !== store.instrument.venue) {
        throw new Error("Repair source did not match");
      }
      const result = store.applyHistory(data.rows, data.asOfMs, closedOnly);
      if (active === interval) {
        callbacks.onHistory?.(interval, result.updated, true, data.mode);
        callbacks.onHistoryError(null);
        if (result.updated) callbacks.onData(interval, store.bars);
      }
    } catch (error) {
      if (!request.signal.aborted && active === interval) {
        callbacks.onHistoryError(error instanceof Error ? error.message : "History repair is unavailable");
      }
    } finally {
      if (repairs.get(interval) === request) repairs.delete(interval);
    }
  }

  function abortRepairs() {
    for (const request of repairs.values()) request.abort();
    repairs.clear();
  }

  function cancelConfirmation() {
    clearTimeout(confirmation);
    confirmation = undefined;
  }

  function scheduleConfirmation(interval: Interval, store: CandleStore) {
    if (confirmation !== undefined) return;
    confirmation = setTimeout(() => {
      confirmation = undefined;
      if (!subscribed || active !== interval || repairs.has(interval)) return;
      nextConfirmationAt = Date.now() + 60_000;
      void repair(interval, store, true);
    }, Math.max(2_000, nextConfirmationAt - Date.now()));
  }

  function applyTick(store: CandleStore, tick: PriceTick) {
    const previous = store.bars.at(-1);
    const result = store.applyTick(tick);
    if (result === "updated" && subscribed && store.interval === active && previous?.provisional &&
        tick.timeMs >= previous.startMs + intervalMs[store.interval]) {
      scheduleConfirmation(store.interval, store);
    }
    return result;
  }

  function connect() {
    retry = undefined;
    if (destroyed) return;
    const current = ++connection;
    subscribed = false;
    if (current > 1) callbacks.onStatus(mode ?? "synthetic", "connecting");
    close = transport.subscribe(event => {
      if (destroyed || current !== connection) return;
      if (event.type === "status") {
        const changed = mode !== undefined && mode !== event.mode;
        mode = event.mode;
        if (changed) {
          loading?.abort();
          cancelConfirmation();
          abortRepairs();
          stores.clear();
          buffered.length = 0;
        }
        callbacks.onStatus(mode, event.status);
        if (changed && selected) void setInterval(active);
        if (event.status === "subscribed" && !subscribed) {
          subscribed = true;
          attempt = 0;
          if (current > 1) {
            for (const [interval, store] of stores) void repair(interval, store);
            if (selected && !stores.has(active) && !loading) void setInterval(active);
          }
        }
        return;
      }
      buffered.push(event.tick);
      if (buffered.length > bufferLimit) buffered.splice(0, 1024);
      if (!stores.has(active)) callbacks.onTick?.(event.tick, "buffered");
      for (const [interval, store] of stores) {
        const result = applyTick(store, event.tick);
        if (interval === active) {
          callbacks.onTick?.(event.tick, result);
          if (result === "updated") callbacks.onData(active, store.bars);
        }
      }
    }, () => {
      if (destroyed || current !== connection) return;
      connection++;
      subscribed = false;
      close?.();
      close = undefined;
      cancelConfirmation();
      abortRepairs();
      callbacks.onStatus(mode ?? "synthetic", "offline");
      if (!destroyed) retry = setTimeout(connect, Math.min(15_000, 500 * 2 ** attempt++));
    }, current === 1);
  }

  connect();

  function setInterval(interval: Interval) {
    return loadHistory(interval, true);
  }

  async function loadHistory(interval: Interval, retryRateLimit: boolean) {
    if (destroyed) return;
    clearTimeout(historyRetry);
    historyRetry = undefined;
    selected = true;
    active = interval;
    cancelConfirmation();
    loading?.abort();
    loading = undefined;
    callbacks.onHistoryError(null);
    const cached = stores.get(interval);
    if (cached) {
      callbacks.onData(active, cached.bars);
      return;
    }
    callbacks.onData(active, []);
    const request = new AbortController();
    const requestedOn = connection;
    loading = request;
    try {
      const data = await transport.fetchHistory(interval, request.signal);
      if (destroyed || loading !== request || request.signal.aborted) return;
      if (data.interval !== interval) throw new Error("History timeframe did not match");
      if (mode !== undefined && data.mode !== mode) throw new Error("History source did not match");
      mode ??= data.mode;
      const store = new CandleStore(data.instrument, interval);
      store.applyHistory(data.rows, data.asOfMs);
      if (!store.bars.length) throw new Error("History contained no usable candles");
      callbacks.onHistory?.(interval, store.bars.length, false, data.mode);
      for (const tick of buffered) applyTick(store, tick);
      stores.set(interval, store);
      callbacks.onData(active, store.bars);
      if (subscribed && requestedOn !== connection) void repair(interval, store);
    } catch (error) {
      if (!destroyed && loading === request && !request.signal.aborted) {
        callbacks.onHistoryError(error instanceof Error ? error.message : "History is unavailable");
        if (loading === request && subscribed && requestedOn !== connection) void setInterval(interval);
        else if (loading === request && !destroyed && retryRateLimit &&
            error instanceof Error && "status" in error && error.status === 429) {
          historyRetry = setTimeout(() => void loadHistory(interval, false), 60_000);
        }
      }
    } finally {
      if (loading === request) loading = undefined;
    }
  }

  return {
    setInterval,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(retry);
      clearTimeout(historyRetry);
      cancelConfirmation();
      loading?.abort();
      abortRepairs();
      close?.();
      stores.clear();
      buffered.length = 0;
    },
  };
}
