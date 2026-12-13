export const intervalMs = { "1min": 60_000, "5min": 300_000, "15min": 900_000 } as const;
export type Interval = keyof typeof intervalMs;

export interface Instrument {
  readonly provider: string;
  readonly symbol: string;
  readonly venue: string;
}

export interface PriceTick {
  readonly timeMs: number;
  readonly price: number;
}

export type FeedMode = "live" | "synthetic";
export type StreamStatus = "connecting" | "subscribed" | "offline";
export type StreamEvent =
  | { type: "status"; mode: FeedMode; status: StreamStatus }
  | { type: "tick"; tick: PriceTick };

export interface HistorySnapshot {
  readonly instrument: Instrument;
  readonly mode: FeedMode;
  readonly interval: Interval;
  readonly asOfMs: number;
  readonly rows: readonly unknown[];
}

export interface Ohlcv {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number | null;
}

export interface Candle extends Ohlcv {
  readonly instrument: Instrument;
  readonly interval: Interval;
  readonly startMs: number;
  readonly origin: "provider" | "quote" | "provider+quote";
  readonly provisional: boolean;
  readonly reconciled: boolean;
  readonly valuesChanged: boolean;
  readonly repairedAtMs: number | null;
}
