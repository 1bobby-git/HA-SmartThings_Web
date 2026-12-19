import { describe, expect, test, vi } from "vitest";

import type { FindGeolocation } from "../../src/advanced/find-geolocation.js";
import { AdvancedSessionError } from "../../src/advanced/authenticated-session.js";
import {
  FindGeolocationPoller,
  MAX_FIND_DEVICES,
  type FindGeolocationDiagnostic
} from "../../src/state/find-geolocation-poller.js";

const POSITION: FindGeolocation = {
  latitude: 37.5,
  longitude: 127.25,
  lastUpdateTime: "2026-12-19T00:00:00.000Z",
  accuracy: 10
};
const INTERVAL = 300_000;

function poller(overrides: Partial<ConstructorParameters<typeof FindGeolocationPoller>[0]> = {}) {
  let now = 1_000_000;
  const read = vi.fn(async (_deviceId: string) => POSITION as FindGeolocation | undefined);
  const apply = vi.fn();
  const diagnostics: FindGeolocationDiagnostic[] = [];
  const instance = new FindGeolocationPoller({
    enabled: true,
    intervalMs: INTERVAL,
    candidates: () => ["dev_a", "dev_b"],
    read,
    apply,
    canRun: () => true,
    now: () => now,
    onDiagnostic: (event) => diagnostics.push(event),
    ...overrides
  });
  return { instance, read, apply, diagnostics, advance: (ms: number) => { now += ms; } };
}

describe("FindGeolocationPoller", () => {
  test("makes no request when disabled, blocked, or without candidates", async () => {
    for (const overrides of [{ enabled: false }, { canRun: () => false }, { candidates: () => [] }]) {
      const { instance, read } = poller(overrides);
      await instance.tick();
      expect(read).not.toHaveBeenCalled();
    }
  });

  test("reads one device per tick in due order and waits the interval before repeating", async () => {
    const { instance, read, apply, advance } = poller();

    await instance.tick();
    await instance.tick();
    await instance.tick();
    expect(read.mock.calls.map((call) => call[0])).toEqual(["dev_a", "dev_b"]);
    expect(apply).toHaveBeenCalledWith("dev_a", POSITION);

    advance(INTERVAL);
    await instance.tick();
    expect(read).toHaveBeenLastCalledWith("dev_a");
  });

  test("backs off a device without a position for three intervals", async () => {
    const { instance, read, advance } = poller({ candidates: () => ["dev_a"] });
    read.mockResolvedValueOnce(undefined);

    await instance.tick();
    advance(INTERVAL);
    await instance.tick();
    expect(read).toHaveBeenCalledTimes(1);
    advance(2 * INTERVAL);
    await instance.tick();
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("pauses the endpoint after repeated HTTP failures and on authentication errors", async () => {
    const http = poller({ candidates: () => ["dev_a"] });
    http.read.mockRejectedValue(new AdvancedSessionError("advanced_http_error", "find_geolocation", 404));
    for (let index = 0; index < 3; index += 1) {
      await http.instance.tick();
      http.advance(60 * 60 * 1000);
    }
    expect(http.read).toHaveBeenCalledTimes(3);
    expect(http.diagnostics.at(-1)).toEqual({ outcome: "paused", code: "advanced_http_error", status: 404 });
    await http.instance.tick();
    expect(http.read).toHaveBeenCalledTimes(3);

    const auth = poller({ candidates: () => ["dev_a"] });
    auth.read.mockRejectedValueOnce(new AdvancedSessionError("advanced_authentication_failed", "find_geolocation", 401));
    await auth.instance.tick();
    auth.advance(10 * 60 * 1000);
    await auth.instance.tick();
    expect(auth.read).toHaveBeenCalledTimes(1);
    auth.advance(30 * 60 * 1000);
    await auth.instance.tick();
    expect(auth.read).toHaveBeenCalledTimes(2);
  });

  test("retries a timeout soon and never rejects a tick", async () => {
    const { instance, read, advance, diagnostics } = poller({ candidates: () => ["dev_a"] });
    read.mockRejectedValueOnce(new AdvancedSessionError("advanced_timeout", "find_geolocation"));

    await expect(instance.tick()).resolves.toBeUndefined();
    advance(60_000);
    await instance.tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(diagnostics)).not.toMatch(/37\.5|127\.25/u);
  });

  test("reads at most the device cap", async () => {
    const ids = Array.from({ length: MAX_FIND_DEVICES + 5 }, (_, index) => `dev_${String(index).padStart(3, "0")}`);
    const { instance, read } = poller({ candidates: () => ids });
    for (let index = 0; index < MAX_FIND_DEVICES + 5; index += 1) await instance.tick();
    expect(new Set(read.mock.calls.map((call) => call[0])).size).toBe(MAX_FIND_DEVICES);
  });
});
