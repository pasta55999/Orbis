import { CandleStore } from "./candles.ts";
import type { Candle, FeedMode, HistorySnapshot, Interval, PriceTick, StreamEvent, StreamStatus } from "./contracts.ts";

interface FeedCallbacks {
  onData(interval: Interval, candles: readonly Candle[]): void;
  onStatus(mode: FeedMode, status: StreamStatus): void;
  onHistoryError(error: string | null): void;
}

interface Transport {
  fetchHistory(interval: Interval, signal: AbortSignal): Promise<HistorySnapshot>;
  subscribe(receive: (event: StreamEvent) => void, onClose: () => void): () => void;
}

const browserTransport: Transport = {
  async fetchHistory(interval, signal) {
    const response = await fetch(`/api/history?interval=${interval}`, { signal });
    if (!response.ok) throw new Error(response.status === 429 ? "History rate limit reached" : "History is unavailable");
    return await response.json() as HistorySnapshot;
  },
  subscribe(receive, onClose) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}/api/stream`);
    const events = new AbortController();
    socket.addEventListener("message", event => receive(JSON.parse(event.data) as StreamEvent), { signal: events.signal });
    socket.addEventListener("close", onClose, { signal: events.signal });
    return () => {
      events.abort();
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    };
  },
};

export function createFeed(callbacks: FeedCallbacks, transport: Transport = browserTransport) {
  const stores = new Map<Interval, CandleStore>();
  const buffered: PriceTick[] = [];
  const bufferLimit = 65_536;
  let active: Interval = "1min";
  let loading: AbortController | undefined;
  let mode: FeedMode = "synthetic";
  let destroyed = false;

  const close = transport.subscribe(event => {
    if (destroyed) return;
    if (event.type === "status") {
      mode = event.mode;
      callbacks.onStatus(mode, event.status);
      return;
    }
    buffered.push(event.tick);
    if (buffered.length > bufferLimit) buffered.splice(0, 1024);
    for (const [interval, store] of stores) {
      if (store.applyTick(event.tick) === "updated" && interval === active) {
        callbacks.onData(active, store.bars);
      }
    }
  }, () => { if (!destroyed) callbacks.onStatus(mode, "offline"); });

  return {
    async setInterval(interval: Interval) {
      if (destroyed) return;
      active = interval;
      loading?.abort();
      callbacks.onHistoryError(null);
      const cached = stores.get(interval);
      if (cached) {
        callbacks.onData(active, cached.bars);
        return;
      }
      callbacks.onData(active, []);
      const request = new AbortController();
      loading = request;
      try {
        const data = await transport.fetchHistory(interval, request.signal);
        if (destroyed || loading !== request || request.signal.aborted) return;
        if (data.interval !== interval) throw new Error("History timeframe did not match");
        const store = new CandleStore(data.instrument, interval);
        store.applyHistory(data.rows, data.asOfMs);
        if (!store.bars.length) throw new Error("History contained no usable candles");
        for (const tick of buffered) store.applyTick(tick);
        stores.set(interval, store);
        callbacks.onData(active, store.bars);
      } catch (error) {
        if (!destroyed && loading === request && !request.signal.aborted) {
          callbacks.onHistoryError(error instanceof Error ? error.message : "History is unavailable");
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      loading?.abort();
      close();
      stores.clear();
      buffered.length = 0;
    },
  };
}
