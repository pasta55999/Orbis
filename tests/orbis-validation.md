# Orbis engineering validation

Baseline: merged application commit `ad707acbfe251493d6df4ef73243e26d97f11b57`. This validation changes no runtime code.

## Architecture

- **Data:** `candles.ts` imports only interval values and shared types from `contracts.ts`. It validates history, aggregates ticks, and records provenance without browser or network APIs. `feed.ts` imports the store and contracts, owns buffering and REST/WebSocket lifecycle, and passes sorted candles to the app. The loopback relay translates Twelve Data or fixture data into those shared contracts. It reuses the store module's tick parser; it does not import chart code.
- **Chart state:** `chart.ts` imports the renderer, pure viewport helpers, and contracts. It owns interaction, pinning, sizing, frame scheduling and teardown. It accepts candle arrays and does not fetch prices. `main.ts` wires feed callbacks to the chart and handles the demo UI and receipts.
- **Viewport and rendering:** `viewport.ts` has no imports and uses binary bounds for visible indices. `render.ts` imports only viewport helpers and the shared candle type. It paints the supplied frame, including provenance and gap marks; it does not decide when a bar is confirmed. The chart assumes sorted, unique candles, and the renderer has a deliberate presentation dependency on provenance fields.

## Measured results

Intel Xeon Platinum 8259CL @ 2.50 GHz, 8 logical CPUs available to Node, Chrome 156.0.8078.47 via CDP. Canvas area: 1200 × 420 CSS pixels, DPR 1. All prices are deterministic fixtures. The harness loads the same application source modules, transpiled with the existing TypeScript dependency, in an inert same-origin page served through production preview; the timings are not measurements of the Vite bundle itself. A separate production-preview smoke exercised the actual built application.

Values are **median / p95**, in milliseconds. History: 30 measured construction/ingestion runs per size after 5 warmups. Tick: 200 means of 250 updates per size after 20 warmup batches; it is a percentile of **batch means**, not a tail percentile of individual ticks. Frame: 60 measured updates per size and zoom after 5 warmups. Callback time covers chart calculations and issuing Canvas commands; it excludes compositor/display latency. Update-to-draw includes the rAF wait but excludes network and presentation.

| Retained candles | Zoom | Bodies drawn per update | Build + history (ms) | Tick batch mean (ms/tick) | Chart frame callback (ms) | Tick to callback end (ms) |
|---:|---|---:|---:|---:|---:|---:|
| 1,000 | Default | 64 | 1.7 / 2.7 | 0.0008 / 0.0016 | 0.6 / 0.7 | 16.5 / 17.5 |
| 1,000 | Max out | 556 | — | — | 1.5 / 1.7 | 16.6 / 17.4 |
| 5,000 | Default | 64 | 8.7 / 10.4 | 0.0008 / 0.0012 | 0.6 / 0.7 | 16.5 / 17.4 |
| 5,000 | Max out | 556 | — | — | 1.5 / 1.6 | 16.5 / 17.3 |
| 10,000 | Default | 64 | 18.6 / 21.6 | 0.0008 / 0.0012 | 0.5 / 0.6 | 16.5 / 17.5 |
| 10,000 | Max out | 556 | — | — | 1.5 / 1.6 | 16.5 / 17.5 |

Max out means the chart's actual zoom limit at this width, not drawing all 10,000 candles at once. The 10,000-candle case explicitly raises the store limit; the demo defaults to 5,000.

| Check | Measured / observed | Inspected in code |
|---|---|---|
| Viewport culling | Instrumented Canvas body calls matched visible counts on every sampled redraw, independent of retained size. | `chart.ts:65–70` selects a visible slice; `viewport.ts:33–47` uses binary bounds; `render.ts:66–88` scans visible gap neighbors and draws only that candle slice. |
| Duplicate, reordered and delayed updates | Duplicate rejected; earlier same-bucket and delayed previous-bucket ticks accepted. Prior candle ended at O/H/L/C **90/130/90/110**. A tick beyond the tail was rejected. A late quote could not replace closed provider OHLC; delayed closed history reconciled the provisional high to **115** and left the omitted slot empty. | `candles.ts:106–124,129–179` handles validation precedence, timestamp ordering, deduplication and the bounded tail. No provider replay guarantee is implied. |
| Repeated teardown | After 5 warmups, **60** chart/feed create/destroy cycles: a queued chart frame at each batch's peak was canceled; tracked rAF, observers, sockets and canvases returned to zero after each cycle. CDP observed window resize and canvas keydown listeners **0 → 1 → 0**. Post-GC JS heap at 0/20/40/60: **1,054,244 / 1,066,068 / 1,066,336 / 1,069,140 bytes**. | `chart.ts:285–301` cancels its frame, disconnects the observer, aborts listeners, clears chart references and resets/removes both canvases. `feed.ts:32–37,218–231` closes the socket and cancels requests/timers. |

No product bug reproduced in these checks. The heap drift of 14,896 bytes does not establish a leak or prove leak-freedom; browser-native/GPU memory and individual instance collection were not measured.

## Reproduce

Use Node 24 and existing project dependencies. Run `npm run build`, then the keyless `npm run relay` and `npm run preview` in separate terminals. With a dedicated local Chrome CDP endpoint on port 29229, run `node tests/validate-browser.mjs`. Override the endpoint with `ORBIS_CDP` or the preview URL with `ORBIS_PREVIEW` if needed. Close unrelated preview tabs for a quieter run. The harness includes no credentials and writes results to stdout.
