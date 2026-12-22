import { describe, expect, test, vi } from "vitest";

import { BRIDGE_LOG_LEVELS, LogThrottle, createLeveledLog } from "../src/logging.js";

describe("bridge log level", () => {
  test.each([
    ["trace", ["info", "warn", "error"]],
    ["debug", ["info", "warn", "error"]],
    ["info", ["info", "warn", "error"]],
    ["warning", ["warn", "error"]],
    ["error", ["error"]]
  ] as const)("%s prints %j", (level, expected) => {
    const lines: string[] = [];
    const log = createLeveledLog(level, {
      info: () => lines.push("info"),
      warn: () => lines.push("warn"),
      error: () => lines.push("error")
    });
    log.info("a");
    log.warn("b");
    log.error("c");
    expect(lines).toEqual([...expected]);
  });

  test("covers every choice of the add-on option", () => {
    expect([...BRIDGE_LOG_LEVELS]).toEqual(["trace", "debug", "info", "warning", "error"]);
  });

  test("passes messages through unchanged", () => {
    const target = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    createLeveledLog("info", target).info("bridge_init:secret");
    expect(target.info).toHaveBeenCalledWith("bridge_init:secret");
  });
});

describe("LogThrottle", () => {
  test("lets one line through per interval and reports how many were held back", () => {
    let now = 5;
    const throttle = new LogThrottle(1_000, () => now);
    expect(throttle.take()).toBe(0);
    for (let index = 0; index < 7; index += 1) {
      now += 100;
      expect(throttle.take()).toBeUndefined();
    }
    now = 1_005;
    expect(throttle.take()).toBe(7);
    now = 5_000;
    expect(throttle.take()).toBe(0);
  });
});
