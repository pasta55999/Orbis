import type { Candle, FeedMode } from "./contracts.ts";
import type { Range } from "./viewport.ts";

export function candleReceipt(candle: Candle, range: Range, mode: FeedMode): string {
  const { instrument, interval, startMs, open, high, low, close, volume, origin,
    provisional, reconciled, valuesChanged, repairedAtMs } = candle;
  const utc = (ms: number) => new Date(ms).toISOString();
  return JSON.stringify({
    version: 1,
    mode,
    instrument: { provider: instrument.provider, symbol: instrument.symbol, venue: instrument.venue },
    timeframe: interval,
    candleStartUtc: utc(startMs),
    viewport: { fromUtc: utc(range.from), toUtc: utc(range.to) },
    ohlc: { open, high, low, close, ...(volume === null ? {} : { volume }) },
    provenance: { origin, provisional, reconciled, valuesChanged,
      ...(repairedAtMs === null ? {} : { repairedAtUtc: utc(repairedAtMs) }) },
  }, null, 2);
}

export async function copyCandleReceipt(json: string, clipboard?: Pick<Clipboard, "writeText">): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(json);
    return true;
  } catch {
    return false;
  }
}
