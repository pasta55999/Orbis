import type { Candle, FeedMode, Interval } from "./contracts.ts";

const entryLimit = 5;

type Observation = {
  lastSeen: number;
  readonly entries: Candle[];
  readonly firstWasOfficial: boolean;
  shortened: boolean;
};

export function lifecycleStage(bar: Candle) {
  if (bar.provisional) {
    if (bar.origin === "provider") return "Open REST candle";
    return bar.origin === "quote" ? "Provisional quotes" : "Provisional REST + quotes";
  }
  return bar.reconciled ? "Reconciled" : "Official";
}

function sameState(a: Candle, b: Candle) {
  return a === b || (a.origin === b.origin && a.provisional === b.provisional &&
    a.reconciled === b.reconciled && a.open === b.open && a.high === b.high &&
    a.low === b.low && a.close === b.close);
}

export function createLifecycleRecorder() {
  const intervals = new Map<Interval, Map<number, Observation>>();
  let generation = 0;
  let source: FeedMode | undefined;

  function reset() {
    intervals.clear();
    generation = 0;
    source = undefined;
  }

  return {
    setSource(mode: FeedMode) {
      if (source !== undefined && source !== mode) reset();
      source = mode;
    },
    reset,
    observe(interval: Interval, bars: readonly Candle[]) {
      let observed = intervals.get(interval);
      if (!observed) {
        observed = new Map();
        intervals.set(interval, observed);
      }
      const current = ++generation;
      for (const bar of bars) {
        const history = observed.get(bar.startMs);
        if (!history) {
          observed.set(bar.startMs, { lastSeen: current, entries: [bar], firstWasOfficial: !bar.provisional, shortened: false });
          continue;
        }
        history.lastSeen = current;
        const last = history.entries[history.entries.length - 1]!;
        if (sameState(last, bar)) continue;
        if (history.entries.length === entryLimit) {
          history.entries.shift();
          history.shortened = true;
        }
        history.entries.push(bar);
      }
      if (observed.size !== bars.length) {
        for (const [startMs, history] of observed) {
          if (history.lastSeen !== current) observed.delete(startMs);
        }
      }
    },
    inspect(interval: Interval, startMs: number) {
      const history = intervals.get(interval)?.get(startMs);
      if (!history) return undefined;
      const { entries, firstWasOfficial, shortened } = history;
      const stages: ReturnType<typeof lifecycleStage>[] = [];
      for (let i = 0; i < entries.length; i++) {
        const stage = i === 0 && firstWasOfficial && !shortened ? "Official" : lifecycleStage(entries[i]!);
        if (stages[stages.length - 1] !== stage) stages.push(stage);
      }
      const after = entries[entries.length - 1]!;
      const before = entries[entries.length - 2];
      const comparison = before && after.reconciled && (
        before.open !== after.open || before.high !== after.high ||
        before.low !== after.low || before.close !== after.close
      ) ? { before, after } : undefined;
      return { stages, firstWasOfficial, shortened, comparison };
    },
  };
}
