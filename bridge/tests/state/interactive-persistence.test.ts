import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { DeviceStore } from "../../src/state/device-store.js";

const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(fn => fn()); vi.useRealTimers(); });
function fixture(deferPersistenceWhile?: () => boolean) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  const dir = mkdtempSync(join(tmpdir(), "stw-interactive-persist-"));
  const path = join(dir, "bridge.sqlite");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const timing = vi.fn();
  const failed = vi.fn();
  const store = new DeviceStore({ sqlitePath: path, onPersistenceTiming: timing,
    onPersistenceError: failed, ...(deferPersistenceWhile ? { deferPersistenceWhile } : {}) });
  let closed = false;
  const close = () => { if (!closed) { closed = true; store.close(); } };
  cleanup.push(close);
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  const update = (level: number) => store.observeAdvancedDeviceSnapshot({ items: [{
    deviceId: "dev_001", locationId: "loc_001", label: "Fixture light",
    status: { components: { main: { switchLevel: { level: { value: level } } } } }
  }] });
  const persisted = () => {
    const row = db.prepare("SELECT inventory_json AS json FROM normalized_inventory WHERE schema_version=1").get() as {json: string} | undefined;
    return row ? JSON.parse(row.json) : undefined;
  };
  return {store, db, close, update, persisted, timing, failed};
}

describe("Bounded interaction-aware inventory durability", () => {
  test("unchanged default five-second persistence and actual latest values", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(4999); expect(f.persisted()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.persisted()).toEqual(f.store.snapshot());
    expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({outcome: "persisted", deferredMs: 0}));
  });
  test("does not snapshot or write in the middle of control, then saves the newest state once idle", async () => {
    let busy = true;
    const f = fixture(() => busy); f.update(10);
    const full = vi.spyOn(f.store, "snapshot");
    const events = vi.fn(); f.store.subscribe(events);
    await vi.advanceTimersByTimeAsync(5000);
    expect(full).not.toHaveBeenCalled(); expect(f.persisted()).toBeUndefined();
    f.update(31); expect(events).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000); expect(full).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(full).toHaveBeenCalledTimes(1);
    expect(f.persisted().devices[0].states[0].value).toBe(31);
    expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({outcome: "persisted", deferredMs: 1250}));
  });
  test("continuous control cannot starve durability beyond the 30-second deferral budget", async () => {
    const f = fixture(() => true); f.update(10);
    await vi.advanceTimersByTimeAsync(34999); expect(f.persisted()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.persisted()).toEqual(f.store.snapshot());
    expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({outcome: "persisted", deferredMs: 30000}));
  });
  test("shutdown flushes even during an active command and cancels the deferred timer", async () => {
    const f = fixture(() => true); f.update(10);
    await vi.advanceTimersByTimeAsync(5000); f.update(89);
    const expected = f.store.snapshot(); f.close();
    expect(f.persisted()).toEqual(expected);
    const writes = f.timing.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000); expect(f.timing).toHaveBeenCalledTimes(writes);
  });
  test("a broken optional scheduler fails open for durability", async () => {
    const f = fixture(() => { throw new Error("synthetic scheduler failure"); }); f.update(10);
    await vi.advanceTimersByTimeAsync(5000); expect(f.persisted()).toEqual(f.store.snapshot());
  });
  test("timing observers cannot cause retries or suppress committed values", async () => {
    const f = fixture(); f.timing.mockImplementation(() => { throw new Error("synthetic observer failure"); });
    f.update(10); await vi.advanceTimersByTimeAsync(5000);
    expect(f.failed).not.toHaveBeenCalled(); expect(f.persisted()).toEqual(f.store.snapshot());
    await vi.advanceTimersByTimeAsync(5000); expect(f.timing).toHaveBeenCalledTimes(1);
  });
  test("SQLite failure retains pending data and retries, including changes made after failure", async () => {
    const f = fixture(); f.update(10);
    f.db.exec("BEGIN IMMEDIATE");
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.failed).toHaveBeenCalledTimes(1);
    expect(f.timing).toHaveBeenCalledWith(expect.objectContaining({outcome: "failed"}));
    f.db.exec("ROLLBACK"); f.update(97);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.persisted()).toEqual(f.store.snapshot());
    expect(f.persisted().devices[0].states[0].value).toBe(97);
  });
});

describe("State pushes rewrite the inventory cache at most once a minute", () => {
  let clock = 0;
  function pushed(f: ReturnType<typeof fixture>, level: number, deviceId = "dev_001"): void {
    clock += 1;
    const frame = `42${JSON.stringify(["api/subscription DEVICE_EVENT", { data: { event_type: "DEVICE_EVENT",
      device_event: { event_id: `event_push_${clock}`, device_id: deviceId, location_id: "loc_001",
        event_time: new Date(Date.UTC(2026, 11, 20, 1) + clock * 1_000).toISOString(), component: "main",
        capability: "switchLevel", attribute: "level", value: level, state_change: true } } }])}`;
    f.store.observe({
      __sanitized: true, source: "playwright-websocket-frame", receivedAt: "2026-12-20T00:00:00.000Z",
      payload: { direction: "received", frame: { payload: frame, truncated: false } }, payloadHash: "fixture"
    });
  }
  const level = (f: ReturnType<typeof fixture>) => f.persisted()?.devices
    .find((device: { id: string }) => device.id === "dev_001")?.states[0].value;
  const writes = (f: ReturnType<typeof fixture>) => f.timing.mock.calls.length;

  test("a sensor that reports every second causes one write a minute, not twelve", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes(f)).toBe(1);
    const events = vi.fn(); f.store.subscribe(events);
    for (let second = 0; second < 180; second += 1) {
      pushed(f, 20 + second);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // Every push still reaches the listeners at once.
    expect(events).toHaveBeenCalledTimes(180);
    expect(writes(f)).toBe(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(level(f)).toBe(199);
    const settled = writes(f);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(writes(f)).toBe(settled);
  });

  test("a change after a quiet minute is saved after five seconds as before", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(120_000);
    pushed(f, 55);
    await vi.advanceTimersByTimeAsync(4_999); expect(level(f)).toBe(10);
    await vi.advanceTimersByTimeAsync(1); expect(level(f)).toBe(55);
  });

  test("a structural change pulls a waiting state save forward to five seconds", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(5_000);
    pushed(f, 41);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(level(f)).toBe(10);
    pushed(f, 1, "dev_002");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.persisted().devices.map((device: { id: string }) => device.id)).toEqual(["dev_001", "dev_002"]);
    expect(level(f)).toBe(41);
    expect(writes(f)).toBe(2);
  });

  test("shutdown saves a state change that was still waiting", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(5_000);
    pushed(f, 77);
    f.close();
    expect(level(f)).toBe(77);
  });

  test("a failed state save is retried after five seconds, not after a minute", async () => {
    const f = fixture(); f.update(10);
    await vi.advanceTimersByTimeAsync(5_000);
    pushed(f, 60);
    f.db.exec("BEGIN IMMEDIATE");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.failed).toHaveBeenCalled();
    f.db.exec("ROLLBACK");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(level(f)).toBe(60);
  });
});
