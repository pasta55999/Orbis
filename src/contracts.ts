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
  readonly origin: "provider" | "quote";
  readonly provisional: boolean;
  readonly reconciled: boolean;
  readonly valuesChanged: boolean;
  readonly repairedAtMs: number | null;
}
