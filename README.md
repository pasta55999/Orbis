# Orbis

*A complete view of the market*

Orbis is a framework-independent financial charting library built from scratch. The demo shows BTC/USD at 1, 5 or 15 minutes, with a provenance strip, missing intervals and a held chart view.

## Screenshots

All screenshots below were captured in **Synthetic replay** mode (no live provider data).

### Live chart, provenance strip, and candle inspection

![Orbis desktop chart showing BTC/USD synthetic replay, provenance strip, missing intervals, and a pinned candle](docs/screenshots/desktop-chart.png)

### Reconciliation after reconnect (`?smoke=repair`)

![Orbis chart showing a reconciled candle pinned in the inspector alongside an unresolved missing-interval gap](docs/screenshots/reconciled-candle.png)

### Responsive narrow layout

<img src="docs/screenshots/mobile-chart.png" alt="Orbis responsive mobile layout" width="320" />

## Run locally

Use Node.js 24 and npm.

```sh
npm ci
npm run relay
# In another terminal:
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). To check TypeScript and build the production page, run `npm run build`. To serve that build, run `npm run preview` and open [http://localhost:4173](http://localhost:4173).

## Milestone 1 smoke check

1. Run `npm run build` and confirm it exits successfully.
2. Open the dev page and look for the Orbis heading and tagline.
3. Once an event key is available, verify intraday OHLC at 1, 5, and 15 minutes and a successful WebSocket subscription with at least one price event for the same instrument and venue. Check permission to display the data separately.

The session preflight confirmed Twelve Data history at all three intervals and a live WebSocket price for BTC/USD on Binance. Display permission was not verified.

## Candle store smoke check

Run `npm test` for deterministic history validation, quote bucketing, REST reconciliation and viewport math. The tests use synthetic data and do not require credentials.

## Historical chart smoke check

Run `npm run dev`, then use the demo page to drag the plot, zoom with the wheel and buttons, click a candle, and step through candles with the arrow keys. Escape clears the pinned candle. Narrow the browser window to check sizing. The chart API takes sorted candles from the store; style its container to give it a size and stack the two canvases as in `src/style.css`. Call `destroy()` when removing the chart.

## Live/Lens/Hold smoke check

- Without a key, the relay automatically runs an accelerated, labeled synthetic replay. For private live verification, supply `TWELVE_DATA_API_KEY` only in the relay process environment and restart the relay. The dev and preview pages proxy to the loopback relay; never put the key in client code or a `VITE_` variable.
- Switch among 1m, 5m and 15m. The same stream serves all intervals; only the history request changes. Inspect the upper strip for REST history and provisional quotes. In synthetic mode, hover over the amber band to inspect missing intervals.
- Pan backwards, pin a candle, wait for the held count to increase, and click **Return to live**. The view should jump to the latest bars. Switching timeframes starts a fresh viewport.
- If the stream disconnects, loaded history stays navigable. Orbis retries the connection (500 ms up to 15 seconds), then requests up to 32 overlapping REST candles per loaded timeframe. Returned closed candles can correct provisional bars; omitted slots remain gaps. A rate-limited repair is not retried on a timer.
- While connected, a rollover queues a short delayed confirmation for the active timeframe, at most once a minute per browser. The relay shares in-flight history and caps real REST requests to four per rolling minute across clients.
- **Known limitation:** Live quote-built candles can stay provisional for a minute or more after close if Twelve Data hasn't published the official historical candle. A later overlap refresh confirms the candle once the closed row is returned. Missing or still-open rows are not marked confirmed.

## Recovery and cleanup smoke checks

- Start the relay without a key and open `http://localhost:5173/?smoke=repair`. This synthetic-only scenario drops the initial WebSocket once, then returns one changed closed candle on repair while leaving the amber gap unresolved. Watch Offline → Connecting → Playing, then inspect the reconciled candle.
- With the same keyless relay freshly started, open `http://localhost:5173/?smoke=confirm` to see that correction during ordinary rollover without dropping the socket.
- Open `http://localhost:5173/?smoke=cycles` with the synthetic relay. It mounts and destroys the real chart/feed 20 times, then mounts a working chart. Only the new socket and two canvases should remain active.

## Copy Candle Receipt

Pin a synthetic candle by clicking it or using the arrow keys, then click **Copy Candle Receipt**. The versioned JSON records the inspected candle, UTC viewport, and provenance. If clipboard access is unavailable or denied, the same JSON is selected in a read-only field for manual copying. Hovered candles, missing intervals, and Twelve Data candles are not eligible; permission to export provider data has not been verified.
