export const minute = 60_000;
export const start = Date.UTC(2025, 0, 1);
export const instrument = { provider: "Twelve Data", symbol: "BTC/USD", venue: "Binance" };

export function row(offset: number, overrides: Record<string, unknown> = {}) {
  return {
    datetime: new Date(start + offset * minute).toISOString().slice(0, 19).replace("T", " "),
    open: "100",
    high: "110",
    low: "90",
    close: "105",
    ...overrides,
  };
}

export function tick(offset: number, price: number) {
  return { timeMs: start + offset, price };
}
