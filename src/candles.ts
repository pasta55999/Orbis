import { intervalMs } from "./contracts.ts";
import type { Candle, Instrument, Interval, Ohlcv, PriceTick } from "./contracts.ts";

type TickResult = "updated" | "invalid" | "duplicate" | "provider" | "outside-tail" | "overflow";

interface HistoryResult {
  updated: number;
  invalid: number;
  conflicts: number;
}

interface QuoteBucket {
  firstMs: number;
  lastMs: number;
  seen: Set<string>;
  overflow: boolean;
}

interface StoreOptions {
  maxBars?: number;
  maxTicksPerBucket?: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

function finite(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function utcTime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value)) return null;
  const iso = value.replace(" ", "T") + ".000Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? ms : null;
}

function sameValues(a: Ohlcv, b: Ohlcv): boolean {
  return a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;
}

function historicalRow(raw: unknown, durationMs: number): (Ohlcv & { startMs: number }) | null {
  const data = record(raw);
  if (!data) return null;
  const startMs = utcTime(data.datetime);
  const open = finite(data.open);
  const high = finite(data.high);
  const low = finite(data.low);
  const close = finite(data.close);
  const volume = data.volume == null ? null : finite(data.volume);
  if (startMs === null || startMs % durationMs !== 0 || open === null || high === null || low === null || close === null) return null;
  if (low > Math.min(open, close) || high < Math.max(open, close)) return null;
  if ((data.volume != null && volume === null) || (volume !== null && volume < 0)) return null;
  return { startMs, open, high, low, close, volume };
}

export function priceTick(raw: unknown): PriceTick | null {
  const data = record(raw);
  if (!data) return null;
  const { timestamp, price } = data;
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 9_999_999_999) return null;
  return typeof price === "number" && Number.isFinite(price) ? { timeMs: timestamp * 1000, price } : null;
}

export class CandleStore {
  readonly instrument: Instrument;
  readonly interval: Interval;
  readonly #durationMs: number;
  readonly #maxBars: number;
  readonly #maxTicksPerBucket: number;
  #bars: Candle[] = [];
  #quotes = new Map<number, QuoteBucket>();

  constructor(instrument: Instrument, interval: Interval, options: StoreOptions = {}) {
    this.instrument = { ...instrument };
    this.interval = interval;
    this.#durationMs = intervalMs[interval];
    this.#maxBars = options.maxBars ?? 5_000;
    this.#maxTicksPerBucket = options.maxTicksPerBucket ?? 65_536;
    if (![this.#maxBars, this.#maxTicksPerBucket].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError("Candle and quote limits must be positive integers");
    }
  }

  get bars(): readonly Candle[] {
    return this.#bars;
  }

  applyHistory(rows: Iterable<unknown>, receivedAtMs: number, closedOnly = false): HistoryResult {
    const result = { updated: 0, invalid: 0, conflicts: 0 };
    const received = new Map<number, Ohlcv & { startMs: number }>();
    for (const raw of rows) {
      const row = historicalRow(raw, this.#durationMs);
      if (!row || row.startMs > receivedAtMs) {
        result.invalid++;
        continue;
      }
      const first = received.get(row.startMs);
      if (!first) received.set(row.startMs, row);
      else if (!sameValues(first, row)) result.conflicts++;
    }

    const byStart = new Map(this.#bars.map(bar => [bar.startMs, bar]));
    for (const row of received.values()) {
      const prior = byStart.get(row.startMs);
      const provisional = row.startMs + this.#durationMs > receivedAtMs;
      if (closedOnly && provisional) continue;
      if (provisional && prior && (prior.origin !== "provider" || !prior.provisional)) continue;
      const changed = prior !== undefined && !sameValues(prior, row);
      if (prior?.origin === "provider" && prior.provisional === provisional && !changed) continue;
      const repaired = !provisional && prior !== undefined;
      byStart.set(row.startMs, {
        ...row, instrument: this.instrument, interval: this.interval, origin: "provider", provisional,
        reconciled: repaired, valuesChanged: repaired && changed, repairedAtMs: repaired ? receivedAtMs : null,
      });
      this.#quotes.delete(row.startMs);
      result.updated++;
    }
    if (result.updated > 0) {
      this.#bars = [...byStart.values()].sort((a, b) => a.startMs - b.startMs).slice(-this.#maxBars);
      this.#pruneQuotes();
    }
    return result;
  }

  applyTick(tick: PriceTick): TickResult {
    if (!Number.isSafeInteger(tick.timeMs) || tick.timeMs < 0 || !Number.isFinite(tick.price)) return "invalid";
    const startMs = Math.floor(tick.timeMs / this.#durationMs) * this.#durationMs;
    const latest = this.#bars.at(-1);
    const index = this.#lowerBound(startMs);
    const prior = this.#bars[index]?.startMs === startMs ? this.#bars[index] : undefined;
    if (prior?.origin === "provider" && !prior.provisional) return "provider";
    if (latest && startMs < latest.startMs - this.#durationMs) return "outside-tail";
    if (this.#bars.length === this.#maxBars && index === 0 && !prior) return "outside-tail";

    const fingerprint = `${tick.timeMs}:${tick.price}`;
    let quotes = this.#quotes.get(startMs);
    if (quotes?.seen.has(fingerprint)) return "duplicate";
    if (quotes && (quotes.overflow || quotes.seen.size >= this.#maxTicksPerBucket)) {
      quotes.overflow = true;
      return "overflow";
    }
    if (!quotes) {
      quotes = { firstMs: tick.timeMs, lastMs: tick.timeMs, seen: new Set(), overflow: false };
      this.#quotes.set(startMs, quotes);
    }
    quotes.seen.add(fingerprint);

    const seeded = prior !== undefined && prior.origin !== "quote";
    const price = tick.price;
    const bar: Candle = {
      instrument: this.instrument, interval: this.interval, startMs,
      open: prior && (seeded || tick.timeMs >= quotes.firstMs) ? prior.open : price,
      high: prior ? Math.max(prior.high, price) : price,
      low: prior ? Math.min(prior.low, price) : price,
      close: prior && tick.timeMs < quotes.lastMs ? prior.close : price,
      volume: null, origin: seeded ? "provider+quote" : "quote", provisional: true,
      reconciled: false, valuesChanged: false, repairedAtMs: null,
    };
    quotes.firstMs = Math.min(quotes.firstMs, tick.timeMs);
    quotes.lastMs = Math.max(quotes.lastMs, tick.timeMs);
    if (prior) this.#bars[index] = bar;
    else if (index === this.#bars.length) this.#bars.push(bar);
    else this.#bars.splice(index, 0, bar);
    if (this.#bars.length > this.#maxBars) {
      this.#bars.splice(0, Math.max(1, Math.floor(this.#maxBars / 100)));
    }
    this.#pruneQuotes();
    return "updated";
  }

  #pruneQuotes(): void {
    const latest = this.#bars.at(-1);
    if (!latest) return;
    const retainFrom = Math.max(this.#bars[0].startMs, latest.startMs - this.#durationMs);
    for (const startMs of this.#quotes.keys()) if (startMs < retainFrom) this.#quotes.delete(startMs);
  }

  #lowerBound(startMs: number): number {
    let lo = 0;
    let hi = this.#bars.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.#bars[mid].startMs < startMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
