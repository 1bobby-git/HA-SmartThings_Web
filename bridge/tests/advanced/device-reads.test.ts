import { describe, expect, test } from "vitest";

import { AdvancedSessionError } from "../../src/advanced/authenticated-session.js";
import { parseDeviceHistory, parseDevicePreferences } from "../../src/advanced/device-reads.js";

describe("device history", () => {
  test("keeps the event facts and drops ids and names", () => {
    const events = parseDeviceHistory({ items: [
      { deviceId: "raw-device", locationId: "raw-location", deviceName: "거실 조명", locationName: "Home",
        time: "2026-12-19T09:03:00Z", component: "main", capability: "switch", attribute: "switch",
        value: "on", unit: "", text: "거실 조명 switch is on", data: { secret: 1 } },
      { time: "bad", component: "main", capability: "switch", attribute: "switch", value: "off" },
      { time: "2026-12-19T09:00:00Z", component: "main", capability: "temperatureMeasurement",
        attribute: "temperature", value: 21.5, unit: "C" }
    ], _links: { next: { href: "https://api.smartthings.com/history?x" } } });
    expect(events).toEqual([
      { time: "2026-12-19T09:03:00.000Z", component: "main", capability: "switch", attribute: "switch",
        value: "on", text: "거실 조명 switch is on" },
      { time: "2026-12-19T09:00:00.000Z", component: "main", capability: "temperatureMeasurement",
        attribute: "temperature", value: 21.5, unit: "C" }
    ]);
    expect(JSON.stringify(events)).not.toMatch(/raw-|secret|href/u);
    expect(parseDeviceHistory({ items: [events[0], events[1]] }, 1)).toHaveLength(1);
    expect(() => parseDeviceHistory({})).toThrow(AdvancedSessionError);
  });
});

describe("device preferences", () => {
  test("keeps titled definitions with their current values", () => {
    const preferences = parseDevicePreferences([
      { name: "onOffReports", title: "On/off report interval", type: "number", value: 600,
        defaultValue: 300, range: "300..1200", options: null, required: false },
      { name: "version", title: "Version", type: "text", value: "1.0", range: "0..0" },
      { name: "mode", title: "Mode", type: "enum", value: "fast", options: { fast: "Fast", slow: "Slow" } },
      { name: "mode", title: "duplicate", type: "enum", value: "slow" },
      { name: "bad name!", type: "text", value: "x" }
    ]);
    expect(preferences).toEqual([
      { name: "onOffReports", title: "On/off report interval", type: "number", value: 600, defaultValue: 300, range: "300..1200" },
      { name: "version", title: "Version", type: "text", value: "1.0" },
      { name: "mode", title: "Mode", type: "enum", value: "fast", options: { fast: "Fast", slow: "Slow" } }
    ]);
    expect(() => parseDevicePreferences({ items: [] })).toThrow(AdvancedSessionError);
  });
});
