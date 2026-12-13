import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { priceTick } from "../src/candles.ts";
import { intervalMs } from "../src/contracts.ts";
import type { FeedMode, HistorySnapshot, Interval, StreamEvent, StreamStatus } from "../src/contracts.ts";

const key = process.env.TWELVE_DATA_API_KEY;
const mode: FeedMode = key ? "live" : "synthetic";
const instrument = { provider: key ? "Twelve Data" : "Synthetic", symbol: "BTC/USD", venue: key ? "Binance" : "Example" };
const allowedOrigins = new Set([5173, 4173].flatMap(port => ["localhost", "127.0.0.1"].map(host => `http://${host}:${port}`)));
const clients = new WebSocketServer({ noServer: true });
const ttl = 60_000;
const cache = new Map<Interval, { until: number; value: Promise<HistorySnapshot> }>();
const fixtureStart = Date.UTC(2025, 0, 1, 8);
const fixtureEdge = fixtureStart + 192 * intervalMs["1min"];
let fixtureElapsed = 0;
let fixtureTimer: ReturnType<typeof setInterval> | undefined;
let upstream: globalThis.WebSocket | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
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

function fixtureHistory(interval: Interval): HistorySnapshot {
  const duration = intervalMs[interval];
  const asOfMs = fixtureEdge + fixtureElapsed;
  const end = Math.floor(fixtureEdge / duration) * duration;
  let previous = 96_350;
  const rows = Array.from({ length: 192 }, (_, i) => {
    const open = previous;
    const close = open + 2 + 8 * Math.sin(i / 15) + 18 * Math.sin(i * 1.7) + 11 * Math.cos(i * 2.3);
    previous = close;
    return {
      datetime: new Date(end - (192 - i) * duration).toISOString().slice(0, 19),
      open, close, high: Math.max(open, close) + 13, low: Math.min(open, close) - 13,
    };
  }).filter((_, i) => i !== 155 && i !== 156);
  return { instrument, mode, interval, asOfMs, rows };
}

async function providerHistory(interval: Interval): Promise<HistorySnapshot> {
  const asOfMs = Date.now();
  const query = new URLSearchParams({
    symbol: instrument.symbol, exchange: instrument.venue, interval, timezone: "UTC", order: "asc", outputsize: "300",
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

function history(interval: Interval): Promise<HistorySnapshot> {
  if (!key) return Promise.resolve(fixtureHistory(interval));
  const now = Date.now();
  const existing = cache.get(interval);
  if (existing && existing.until > now) return existing.value;
  const value = providerHistory(interval);
  cache.set(interval, { until: now + ttl, value });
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
  const socket = new globalThis.WebSocket(url);
  upstream = socket;
  socket.addEventListener("open", () => {
    if (upstream !== socket) return;
    socket.send(JSON.stringify({ action: "subscribe", params: { symbols: `${instrument.symbol}:${instrument.venue}` } }));
    heartbeat = setInterval(() => {
      if (socket.readyState === globalThis.WebSocket.OPEN) socket.send('{"action":"heartbeat"}');
    }, 10_000);
  });
  socket.addEventListener("message", event => {
    if (upstream !== socket || typeof event.data !== "string") return;
    try {
      const value = JSON.parse(event.data);
      const matches = (entry: { symbol?: string; exchange?: string } | null) =>
        entry?.symbol === instrument.symbol && entry.exchange?.toLowerCase() === instrument.venue.toLowerCase();
      if (value.event === "subscribe-status") setStatus(Array.isArray(value.success) && value.success.some(matches) ? "subscribed" : "offline");
      if (status === "subscribed" && value.event === "price" && matches(value)) {
        const tick = priceTick(value);
        if (tick) broadcast({ type: "tick", tick });
      }
    } catch {
      // Ignore unsupported upstream messages without logging payloads or the key.
    }
  });
  socket.addEventListener("error", () => { if (upstream === socket) setStatus("offline"); });
  socket.addEventListener("close", () => {
    if (upstream !== socket) return;
    clearInterval(heartbeat);
    upstream = undefined;
    setStatus("offline");
  });
}

function stopUpstream() {
  clearInterval(heartbeat);
  clearInterval(fixtureTimer);
  fixtureTimer = undefined;
  const socket = upstream;
  upstream = undefined;
  socket?.close();
  status = "connecting";
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const interval = url.searchParams.get("interval");
  if (request.method !== "GET" || url.pathname !== "/api/history") return send(response, 404, { error: "Not found" });
  if (interval !== "1min" && interval !== "5min" && interval !== "15min") return send(response, 400, { error: "Invalid interval" });
  try {
    send(response, 200, await history(interval));
  } catch (error) {
    const code = error instanceof HistoryError ? error.status : 502;
    send(response, code, { error: code === 429 ? "Provider rate limit reached" : "History is unavailable" });
  }
});
server.on("upgrade", (request, socket, head) => {
  if (request.url !== "/api/stream" || !allowedOrigins.has(request.headers.origin ?? "")) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  clients.handleUpgrade(request, socket, head, client => {
    client.on("error", () => client.terminate());
    client.on("close", () => { if (clients.clients.size === 0) stopUpstream(); });
    client.send(JSON.stringify({ type: "status", mode, status } satisfies StreamEvent));
    startUpstream();
  });
});
server.listen(8787, "127.0.0.1", () => console.log(`Orbis relay ready on 127.0.0.1:8787 (${mode})`));
