import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import type { HistorySnapshot, StreamEvent } from "../src/contracts.ts";

test("loopback relay disconnects once, bounds fixture repair, and preserves an omitted bucket", { timeout: 15_000 }, async ({ signal }) => {
  const { TWELVE_DATA_API_KEY: _key, ...env } = process.env;
  const relay = spawn(process.execPath, ["server/relay.ts"], {
    env: { ...env, ORBIS_RELAY_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const clients = new Set<WebSocket>();
  let address: string;
  function connect(path: string) {
    const socket = new WebSocket(`ws://${address}/api/stream${path}`, { origin: "http://localhost:5173" });
    clients.add(socket);
    return socket;
  }
  async function subscribed(socket: WebSocket) {
    const messages = on(socket, "message", { signal });
    for await (const [raw] of messages) {
      const event = JSON.parse(String(raw)) as StreamEvent;
      if (event.type !== "status" || event.status !== "subscribed") continue;
      assert.equal(event.mode, "synthetic");
      return;
    }
  }
  try {
    const ready = once(relay.stdout, "data", { signal });
    await Promise.race([ready, once(relay, "exit", { signal }).then(([code]) => { throw new Error(`Relay exited: ${code}`); })]);
    const listening = String((await ready)[0]).match(/(127\.0\.0\.1:\d+) \(synthetic\)/);
    assert(listening);
    address = listening[1];
    const history = async (query: string) => {
      const response = await fetch(`http://${address}/api/history?interval=1min&smoke=repair${query}`);
      assert.equal(response.status, 200);
      return await response.json() as HistorySnapshot;
    };
    const initial = await history("");
    const socket = connect("?smoke=repair");
    const disconnected = once(socket, "close");
    await subscribed(socket);
    assert.equal((await disconnected)[0], 1012);
    const next = connect("");
    await subscribed(next);
    const repaired = await history("&repair=1");
    const starts = (snapshot: HistorySnapshot) => snapshot.rows.map(row => (row as { datetime: string }).datetime);
    assert.equal(repaired.rows.length, 30);
    assert.equal(starts(repaired).at(-1), "2025-01-01T11:12:00");
    assert(!starts(initial).includes("2025-01-01T10:45:00"));
    assert(starts(repaired)[0] < "2025-01-01T10:45:00");
    assert(!starts(repaired).includes("2025-01-01T10:45:00"));
    const nextClosed = once(next, "close");
    next.close();
    await nextClosed;
  } finally {
    for (const client of clients) client.terminate();
    if (relay.exitCode === null && relay.signalCode === null) {
      const exited = once(relay, "exit");
      relay.kill();
      await exited;
    }
  }
});
