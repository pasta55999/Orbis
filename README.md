# Orbis

*A complete view of the market*

Orbis is a framework-independent financial charting library built from scratch. This first milestone sets up the project and serves the demo page; chart rendering and data handling are not implemented yet.

## Run locally

Use Node.js 24 and npm.

```sh
npm ci
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). To check TypeScript and build the production page, run `npm run build`. To serve that build, run `npm run preview` and open [http://localhost:4173](http://localhost:4173).

## Milestone 1 smoke check

1. Run `npm run build` and confirm it exits successfully.
2. Open the dev page and look for the Orbis heading and tagline.
3. Once an event key is available, verify intraday OHLC at 1, 5, and 15 minutes and a successful WebSocket subscription with at least one price event for the same instrument and venue. Check permission to display the data separately.

The Twelve Data preflight is pending. Keep `TWELVE_DATA_API_KEY` server-side when the relay is added. The relay and test scripts are reserved for later milestones; this scaffold does not display synthetic or live market data.
