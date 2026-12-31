import { describe, expect, test, vi } from "vitest";
import { MissedEventRecovery } from "../../src/state/missed-event-recovery.js";

const MINUTE = 60_000;

function fixture() {
  let now = 10 * MINUTE;
  let connectedAt = 0;
  const reconnect = vi.fn(() => { connectedAt = now; });
  const diagnostic = vi.fn();
  const recovery = new MissedEventRecovery({ now: () => now, connectedAtMs: () => connectedAt, reconnect, onDiagnostic: diagnostic });
  return { recovery, reconnect, diagnostic, time: (value: number) => { now = value; }, now: () => now };
}

describe("recovery of a live connection that lost its event subscription", () => {
  test("reconnects when a full read finds a change that no live event delivered", () => {
    const f = fixture();
    f.recovery.observeEvent();
    f.time(12 * MINUTE + 10_000);
    f.recovery.observeMissedChanges([11 * MINUTE]);
    expect(f.reconnect).toHaveBeenCalledOnce();
    expect(f.diagnostic).toHaveBeenCalledWith({ attempt: 1, missedChanges: 1, quietMs: 130_000, nextAttemptAfterMs: 5 * MINUTE });
  });

  test("a quiet home without changes never reconnects", () => {
    const f = fixture();
    f.recovery.observeEvent();
    for (let minute = 12; minute < 24 * 60; minute += 2) {
      f.time(minute * MINUTE); f.recovery.observeMissedChanges([]); f.recovery.tick();
    }
    expect(f.reconnect).not.toHaveBeenCalled();
  });

  test("one lost event on a stream that still delivers is not a dead subscription", () => {
    const f = fixture();
    f.time(12 * MINUTE); f.recovery.observeEvent();
    f.time(12 * MINUTE + 30_000); f.recovery.observeMissedChanges([11 * MINUTE]);
    f.time(14 * MINUTE); f.recovery.observeMissedChanges([11 * MINUTE]);
    expect(f.reconnect).not.toHaveBeenCalled();
  });

  test("ignores changes from before the page was subscribed", () => {
    const f = fixture();
    f.recovery.observeMissedChanges([0, 29_000]);
    f.time(20 * MINUTE); f.recovery.tick();
    expect(f.reconnect).not.toHaveBeenCalled();
  });

  test("gives the event of a fresh change time to arrive", () => {
    const late = fixture();
    late.recovery.observeMissedChanges([late.now()]);
    late.time(10 * MINUTE + 5_000); late.recovery.observeEvent();
    late.time(30 * MINUTE); late.recovery.tick();
    expect(late.reconnect).not.toHaveBeenCalled();
    const never = fixture();
    never.recovery.observeMissedChanges([never.now()]);
    expect(never.reconnect).not.toHaveBeenCalled();
    never.time(10 * MINUTE + 20_000); never.recovery.tick();
    expect(never.reconnect).toHaveBeenCalledOnce();
  });

  test("backs off while reconnecting does not help, and keeps the waiting attempt", () => {
    const f = fixture();
    const attempts: number[] = [];
    f.reconnect.mockImplementation(() => { attempts.push(f.now() / MINUTE); });
    for (let minute = 10; minute <= 250; minute += 2) {
      f.time(minute * MINUTE); f.recovery.observeMissedChanges([f.now() - MINUTE]);
    }
    expect(attempts).toEqual([10, 16, 26, 46, 86, 166]);
  });

  test("a live event cancels a waiting attempt, and a long healthy stream resets the back-off", () => {
    const f = fixture();
    f.recovery.observeMissedChanges([f.now() - MINUTE]);
    f.time(13 * MINUTE); f.recovery.observeMissedChanges([12 * MINUTE]);
    f.time(14 * MINUTE); f.recovery.observeEvent();
    f.time(30 * MINUTE); f.recovery.tick();
    expect(f.reconnect).toHaveBeenCalledOnce();
    f.time(50 * MINUTE); f.recovery.observeEvent();
    f.time(53 * MINUTE); f.recovery.observeMissedChanges([51 * MINUTE]);
    expect(f.reconnect).toHaveBeenCalledTimes(2);
    expect(f.diagnostic.mock.calls[1]?.[0]).toMatchObject({ attempt: 1 });
  });
});
