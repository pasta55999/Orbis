import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { priceTick } from "../src/candles.ts";
import { intervalMs } from "../src/contracts.ts";
import type { FeedMode, HistorySnapshot, Interval, StreamEvent, StreamStatus } from "../src/contracts.ts";

const key = process.env.TWELVE_DATA_API_KEY;
const port = Number(process.env.ORBIS_RELAY_PORT ?? 8787);
const mode: FeedMode = key ? "live" : "synthetic";
const instrument = { provider: key ? "Twelve Data" : "Synthetic", symbol: "BTC/USD", venue: key ? "Binance" : "Example" };
const allowedOrigins = new Set([5173, 4173].flatMap(port => ["localhost", "127.0.0.1"].map(host => `http://${host}:${port}`)));
const clients = new WebSocketServer({ noServer: true });
const ttl = 60_000;
const cache = new Map<string, { until: number; value: Promise<HistorySnapshot> }>();
const repairBars = 32;
const historyBudget = 4;
const requestStarts: number[] = [];
const fixtureStart = Date.UTC(2025, 0, 1, 8);
const fixtureEdge = fixtureStart + 192 * intervalMs["1min"];
let fixtureElapsed = 0;
let fixtureTimer: ReturnType<typeof setInterval> | undefined;
let upstream: WebSocket | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let subscribeTimeout: ReturnType<typeof setTimeout> | undefined;
let status: StreamStatus = "connecting";

class HistoryError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("History is unavailable");
    this.status = status;
  }
}

function send(response: ServerResponse, statusCode: number, body: unknown) {
  response.writeHead(statusCode, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

function fixtureHistory(interval: Interval, repair: boolean, smoke: string | null): HistorySnapshot {
  const duration = intervalMs[interval];
  const asOfMs = fixtureEdge + Math.max(fixtureElapsed, smoke === "repair" && repair ? intervalMs["1min"] : 0);
  const end = Math.floor(fixtureEdge / duration) * duration;
  let previous = 96_350;
  const gapStart = smoke === "repair" || smoke === "confirm" ? 165 : 155;
  const rows = Array.from({ length: 192 }, (_, i) => {
    const open = previous;
    const close = open + 2 + 8 * Math.sin(i / 15) + 18 * Math.sin(i * 1.7) + 11 * Math.cos(i * 2.3);
    previous = close;
    return {
      datetime: new Date(end - (192 - i) * duration).toISOString().slice(0, 19),
      open, close, high: Math.max(open, close) + 13, low: Math.min(open, close) - 13,
    };
  }).filter((_, i) => (!repair || i >= 192 - (repairBars - 1)) && i !== gapStart && i !== gapStart + 1);
  if (repair && interval === "1min" && (smoke === "repair" || (smoke === "confirm" && asOfMs >= fixtureEdge + duration))) {
    rows.push({
      datetime: new Date(fixtureEdge).toISOString().slice(0, 19),
      open: 96_745, high: 96_875, low: 96_720, close: 96_780,
    });
  }
  return { instrument, mode, interval, asOfMs, rows };
}

async function providerHistory(interval: Interval, repair: boolean): Promise<HistorySnapshot> {
  const asOfMs = Date.now();
  const query = new URLSearchParams({
    symbol: instrument.symbol, exchange: instrument.venue, interval, timezone: "UTC", order: "asc",
    outputsize: String(repair ? repairBars : 300),
  });
  const response = await fetch(`https://api.twelvedata.com/time_series?${query}`, {
    headers: { Authorization: `apikey ${key}` }, signal: AbortSignal.timeout(8_000),
  });
  const body = await response.json() as { code?: number; meta?: { symbol?: string; exchange?: string; interval?: string }; values?: unknown[] };
  if (response.status === 429 || body.code === 429) throw new HistoryError(429);
  if (!response.ok || !Array.isArray(body.values) || body.meta?.symbol !== instrument.symbol ||
    body.meta.exchange?.toLowerCase() !== instrument.venue.toLowerCase() || body.meta.interval !== interval) {
    throw new HistoryError(502);
  }
  return { instrument, mode, interval, asOfMs, rows: body.values };
}

function history(interval: Interval, repair: boolean, smoke: string | null): Promise<HistorySnapshot> {
  if (!key) return Promise.resolve(fixtureHistory(interval, repair, smoke));
  const cacheKey = `${interval}:${repair}`;
  const now = Date.now();
  const existing = cache.get(cacheKey);
  if (existing && existing.until > now) return existing.value;
  while (requestStarts.length && requestStarts[0] <= now - ttl) requestStarts.shift();
  if (requestStarts.length >= historyBudget) throw new HistoryError(429);
  requestStarts.push(now);
  const value = providerHistory(interval, repair);
  cache.set(cacheKey, { until: Infinity, value });
  void value.then(() => {
    if (cache.get(cacheKey)?.value === value) cache.set(cacheKey, { until: Date.now() + (repair ? 5_000 : ttl), value });
  }, () => {});
  void value.catch(error => {
    if (cache.get(cacheKey)?.value !== value) return;
    if (error instanceof HistoryError && error.status === 429) cache.set(cacheKey, { until: Date.now() + ttl, value });
    else cache.delete(cacheKey);
  });
  return value;
}

function broadcast(event: StreamEvent) {
  const message = JSON.stringify(event);
  for (const client of clients.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (client.bufferedAmount > 256_000) client.terminate();
    else client.send(message);
  }
}

function setStatus(next: StreamStatus) {
  if (status === next) return;
  status = next;
  broadcast({ type: "status", mode, status });
}

function startUpstream() {
  if (!key) {
    if (fixtureTimer) return;
    setStatus("subscribed");
    fixtureTimer = setInterval(() => {
      fixtureElapsed += 15_000;
      broadcast({ type: "tick", tick: {
        timeMs: fixtureEdge + fixtureElapsed,
        price: 96_730 + 20 * Math.sin(fixtureElapsed / 40_000) + 12 * Math.cos(fixtureElapsed / 80_000),
      } });
    }, 400);
    return;
  }
  if (upstream) return;
  setStatus("connecting");
  const url = new URL("wss://ws.twelvedata.com/v1/quotes/price");
  url.searchParams.set("apikey", key);
  const socket = new WebSocket(url, { handshakeTimeout: 8_000 });
  upstream = socket;
  subscribeTimeout = setTimeout(() => socket.terminate(), 10_000);
  socket.on("open", () => {
    if (upstream !== socket) return;
    socket.send(JSON.stringify({ action: "subscribe", params: { symbols: `${instrument.symbol}:${instrument.venue}` } }));
    heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"action":"heartbeat"}');
    }, 10_000);
  });
  socket.on("message", (data, binary) => {
    if (upstream !== socket || binary) return;
    try {
      const value = JSON.parse(data.toString());
      const matches = (entry: { symbol?: string; exchange?: string } | null) =>
        entry?.symbol === instrument.symbol && entry.exchange?.toLowerCase() === instrument.venue.toLowerCase();
      if (value.event === "subscribe-status") {
        clearTimeout(subscribeTimeout);
        if (Array.isArray(value.success) && value.success.some(matches)) setStatus("subscribed");
        else socket.terminate();
      }
      if (status === "subscribed" && value.event === "price" && matches(value)) {
        const tick = priceTick(value);
        if (tick) broadcast({ type: "tick", tick });
      }
    } catch {
      // Ignore unsupported upstream messages without logging payloads or the key.
    }
  });
  socket.on("error", () => socket.terminate());
  socket.on("close", () => {
    if (upstream !== socket) return;
    clearInterval(heartbeat);
    clearTimeout(subscribeTimeout);
    upstream = undefined;
    status = "connecting";
    for (const client of clients.clients) client.close(1012, "Upstream disconnected");
  });
}

function stopUpstream() {
  clearInterval(heartbeat);
  clearTimeout(subscribeTimeout);
  clearInterval(fixtureTimer);
  fixtureTimer = undefined;
  const socket = upstream;
  upstream = undefined;
  socket?.terminate();
  status = "connecting";
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const interval = url.searchParams.get("interval");
  if (request.method !== "GET" || url.pathname !== "/api/history") return send(response, 404, { error: "Not found" });
  if (interval !== "1min" && interval !== "5min" && interval !== "15min") return send(response, 400, { error: "Invalid interval" });
  try {
    send(response, 200, await history(interval, url.searchParams.get("repair") === "1", url.searchParams.get("smoke")));
  } catch (error) {
    const code = error instanceof HistoryError ? error.status : 502;
    send(response, code, { error: code === 429 ? "Provider rate limit reached" : "History is unavailable" });
  }
});
server.on("upgrade", (request, socket, head) => {
  const smoke = !key && request.url === "/api/stream?smoke=repair";
  if ((request.url !== "/api/stream" && request.url !== "/api/stream?smoke=repair") || !allowedOrigins.has(request.headers.origin ?? "")) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  clients.handleUpgrade(request, socket, head, client => {
    if (smoke && clients.clients.size === 1) fixtureElapsed = 0;
    const forceDisconnect = smoke ? setTimeout(() => {
      client.close(1012, "Fixture interruption");
    }, 2800) : undefined;
    client.on("error", () => client.terminate());
    client.on("close", () => {
      clearTimeout(forceDisconnect);
      if (clients.clients.size === 0) stopUpstream();
    });
    client.send(JSON.stringify({ type: "status", mode, status } satisfies StreamEvent));
    startUpstream();
  });
});
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(`Orbis relay ready on 127.0.0.1:${address.port} (${mode})`);
});
