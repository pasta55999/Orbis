import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus } from "node:os";
import ts from "typescript";

const root = new URL("../src/", import.meta.url);
const devtools = process.env.ORBIS_CDP ?? "http://localhost:29229";
const preview = process.env.ORBIS_PREVIEW ?? "http://localhost:4173/";
const tab = await (await fetch(devtools + "/json/new?about:blank", { method: "PUT" })).json();
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
const pending = new Map();
let id = 0;
ws.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  pending.get(message.id)?.(message);
  pending.delete(message.id);
};
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  pending.set(++id, reply => reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result));
  ws.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true,
  });
  assert(!exceptionDetails, exceptionDetails?.exception?.description);
  return result.value;
}
async function heap() {
  await cdp("HeapProfiler.collectGarbage");
  return (await cdp("Runtime.getHeapUsage")).usedSize;
}

const sources = Object.fromEntries(await Promise.all(
  ["contracts", "candles", "viewport", "render", "chart", "feed"].map(async name => {
    const input = await readFile(new URL(name + ".ts", root), "utf8");
    return [name, ts.transpileModule(input, { compilerOptions: {
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true,
    }}).outputText];
  }),
));

function install(sources) {
  const urls = {};
  for (const [name, source] of Object.entries(sources)) {
    const code = source.replace(/from "\.\/(\w+)\.ts"/g, (_, dep) => 'from "' + urls[dep] + '"');
    urls[name] = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  }
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:1200px;height:420px";
  document.body.append(container);
  const nativeRAF = requestAnimationFrame.bind(window);
  const nativeCancel = cancelAnimationFrame.bind(window);
  const pendingFrames = new Set();
  const observers = new Set();
  const sockets = new Set();
  let sample;
  let deliveries = 0;
  const clock = () => performance.now();
  window.requestAnimationFrame = callback => {
    const frame = nativeRAF(time => {
      pendingFrames.delete(frame);
      deliveries++;
      const start = clock();
      callback(time);
      if (sample && sample.bodies) {
        sample.callbackMs = clock() - start;
        sample.latencyMs = clock() - sample.requested;
      }
    });
    pendingFrames.add(frame);
    return frame;
  };
  window.cancelAnimationFrame = frame => {
    pendingFrames.delete(frame);
    nativeCancel(frame);
  };
  window.ResizeObserver = class extends ResizeObserver {
    observe(...args) { observers.add(this); super.observe(...args); }
    disconnect() { observers.delete(this); super.disconnect(); }
  };
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      sockets.add(this);
      this.addEventListener("close", () => sockets.delete(this), { once: true });
    }
  };
  const fillRect = CanvasRenderingContext2D.prototype.fillRect;
  CanvasRenderingContext2D.prototype.fillRect = function (...args) {
    if (sample && (this.fillStyle === "#42d9ac" || this.fillStyle === "#ff7888")) sample.bodies++;
    return fillRect.apply(this, args);
  };
  const frame = () => new Promise(resolve => nativeRAF(resolve));
  const wait = async predicate => {
    const deadline = clock() + 5000;
    while (!predicate()) {
      if (clock() > deadline) throw new Error("Resource wait timed out");
      await frame();
    }
  };
  const resources = () => ({
    pendingFrames: pendingFrames.size, observers: observers.size, sockets: sockets.size,
    canvases: container.querySelectorAll("canvas").length,
  });
  function check(ok, message) {
    if (!ok) throw new Error(message);
  }
  function stats(values) {
    const sorted = values.toSorted((a,b) => a-b);
    return [0.5, 0.95].map(q => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(4)));
  }
  window.orbisValidation = (async () => {
    const [{ CandleStore }, { createChart }, { createFeed }, { visibleIndices }] =
      await Promise.all(["candles", "chart", "feed", "viewport"].map(name => import(urls[name])));
    const minute = 60_000, start = Date.UTC(2025, 0, 1);
    const instrument = { provider: "Validation", symbol: "BTC/USD", venue: "Example" };
    const fixtures = n => Array.from({ length: n }, (_, i) => ({
      datetime: new Date(start + i * minute).toISOString().slice(0, 19),
      open: 100 + i % 9, high: 115, low: 85, close: 102 + i % 9,
    }));
    const build = (n, rows) => {
      const store = new CandleStore(instrument, "1min", { maxBars: n });
      store.applyHistory(rows, start + rows.length * minute);
      return store;
    };
    return {
      resources, container, deliveries: () => deliveries,
      createChart: () => createChart(container),
      async perf() {
        const result = [];
        for (const n of [1000, 5000, 10000]) {
          const rows = fixtures(n);
          const times = [];
          for (let i = 0; i < 35; i++) {
            const at = clock();
            const store = build(n, rows);
            const elapsed = clock() - at;
            check(store.bars.length === n, "unexpected store retention");
            if (i >= 5) times.push(elapsed);
          }
          const store = build(n, rows.slice(0, -1));
          const batchSize = 250;
          const ticks = Array.from({ length: 220 * batchSize }, (_, i) => ({ timeMs: start + (n - 1) * minute + i, price: 103 + i % 12 }));
          const tickTimes = [];
          for (let first = 0; first < ticks.length; first += batchSize) {
            let updated = 0;
            const at = clock();
            for (let i = first; i < first + batchSize; i++) updated += Number(store.applyTick(ticks[i]) === "updated");
            const perTick = (clock() - at) / batchSize;
            check(updated === batchSize, "benchmark tick not accepted");
            if (first >= 20 * batchSize) tickTimes.push(perTick);
          }
          const chart = createChart(container);
          chart.setData(store.bars);
          await frame();
          for (const zoom of ["default", "max-out"]) {
            if (zoom === "max-out") chart.zoom(1e6);
            await frame();
            const range = chart.getViewportRange();
            const [first, end] = visibleIndices(store.bars, range, minute);
            const draws = [], latency = [];
            for (let i = 0; i < 65; i++) {
              sample = { requested: clock(), bodies: 0 };
              store.applyTick({ timeMs: ticks.at(-1).timeMs + i + 1, price: 101 + i % 11 });
              chart.setData(store.bars);
              await frame();
              check(sample.bodies === end - first, "candle draw count differs from visible range");
              if (i >= 5) {
                draws.push(sample.callbackMs);
                latency.push(sample.latencyMs);
              }
              sample = undefined;
            }
            result.push({ n, zoom, visible: end - first, drawn: end - first,
              historyMs: stats(times), tickBatchMeanMs: stats(tickTimes),
              frameCallbackMs: stats(draws), tickToDrawEndMs: stats(latency) });
          }
          chart.destroy();
        }
        return result;
      },
      integrity() {
        const store = build(10, fixtures(1));
        const tick = (bucket, seconds, price) => store.applyTick({ timeMs: start + bucket * minute + seconds * 1000, price });
        tick(1, 45, 110);
        const duplicate = tick(1, 45, 110);
        const earlier = tick(1, 10, 90);
        tick(2, 5, 120);
        const delayed = tick(1, 25, 130);
        const { open, high, low, close } = store.bars.at(-2);
        tick(4, 5, 140);
        const tooOld = tick(1, 50, 200);
        const official = tick(0, 59, 999);
        const history = store.applyHistory(fixtures(2).slice(1), start + 5 * minute);
        const repaired = store.bars[1];
        const gap = !store.bars.some(bar => bar.startMs === start + 3 * minute);
        check(duplicate === "duplicate" && earlier === "updated" && delayed === "updated" &&
          open === 90 && high === 130 && low === 90 && close === 110 && tooOld === "outside-tail" &&
          official === "provider" && store.bars[0].high === 115 && history.updated === 1 &&
          repaired.high === 115 && repaired.reconciled && !repaired.provisional && gap, "integrity mismatch");
        return { duplicate, earlier, delayed, priorOHLC: [open, high, low, close], tooOld, official,
          correctedHigh: repaired.high, reconciled: repaired.reconciled, gap };
      },
      async cycles(count) {
        const store = build(1000, fixtures(1000));
        let peak = 0;
        for (let i = 0; i < count; i++) {
          const chart = createChart(container);
          chart.setData(store.bars);
          let subscribed = false;
          const feed = createFeed({ onData() {}, onHistoryError() {},
            onStatus(mode, status) { subscribed ||= mode === "synthetic" && status === "subscribed"; },
          });
          await wait(() => subscribed);
          chart.setData(store.bars);
          const scheduled = deliveries;
          peak = Math.max(peak, pendingFrames.size);
          const canvases = [...container.querySelectorAll("canvas")];
          chart.destroy();
          feed.destroy();
          await wait(() => sockets.size === 0);
          check(scheduled === deliveries, "cancelled animation frame fired");
          check(Object.values(resources()).every(n => n === 0) &&
            canvases.every(canvas => !canvas.width && !canvas.height), "resources not released");
        }
        return { count, peakPendingAtDestroy: peak, ...resources() };
      },
    };
  })();
}

try {
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  // A same-origin JSON endpoint is deliberately inert; no mounted demo skews counters.
  await cdp("Page.navigate", { url: new URL("/api/history?interval=1min", preview).href });
  for (let attempt = 0; ; attempt++) {
    if (await evaluate("document.readyState === 'complete' && location.pathname === '/api/history'")) break;
    if (attempt === 100) throw new Error("Production preview did not load");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  console.log(JSON.stringify({ cpu: cpus()[0].model, availableParallelism: availableParallelism(), chrome: (await cdp("Browser.getVersion")).product }));
  await evaluate(`(${install})(${JSON.stringify(sources)})`);
  console.log("Performance", JSON.stringify(await evaluate("(async()=> (await orbisValidation).perf())()")));
  console.log("Integrity", JSON.stringify(await evaluate("(async()=> (await orbisValidation).integrity())()")));
  const listeners = await evaluate(`(async () => {
    const v = await orbisValidation;
    const count = (target, type) => getEventListeners(target)[type]?.length ?? 0;
    const before = count(window, "resize");
    const chart = v.createChart();
    const canvas = v.container.lastElementChild;
    const mounted = [count(window, "resize"), count(canvas, "keydown")];
    chart.destroy();
    const after = [count(window, "resize"), count(canvas, "keydown")];
    if (mounted[0] !== before + 1 || mounted[1] !== 1 || after[0] !== before || after[1] !== 0) {
      throw Error("DOM listeners not released");
    }
    return { windowResize: [before, mounted[0], after[0]], canvasKeydown: [0, mounted[1], after[1]] };
  })()`);
  console.log("Listeners", JSON.stringify(listeners));
  await evaluate("(async()=> (await orbisValidation).cycles(5))()");
  const heaps = [await heap()];
  for (let i = 0; i < 3; i++) {
    console.log("Cleanup", JSON.stringify(await evaluate("(async()=> (await orbisValidation).cycles(20))()")));
    heaps.push(await heap());
  }
  console.log("Post-GC JS heap bytes after measured cycles 0/20/40/60:", heaps.join(", "));
} finally {
  ws.close();
  await fetch(devtools + "/json/close/" + tab.id);
}
