import { describe, expect, test } from "vitest";
import { DeviceStore } from "../../src/state/device-store.js";
import { sanitizeCaptureRecord } from "../../src/state/capture-store.js";

const at = (minute: number) => `2026-12-27T00:${String(minute).padStart(2, "0")}:00.000Z`;

function inventory(attribute: string, value: unknown, minute: number, locationId = "loc_001") {
  return { devices: [{ deviceId: "dev_001", locationId, label: "Sensor",
    status: { components: { main: { sensorCapability: { [attribute]: { value, timestamp: at(minute) } } } } } }] };
}

function live(store: DeviceStore, attribute: string, value: unknown, minute: number): void {
  store.observe(sanitizeCaptureRecord("playwright-websocket-frame", { direction: "received", connectionId: "ws_1",
    frame: { truncated: false, payload: `42${JSON.stringify(["api/subscription DEVICE_EVENT", { data: { event_type: "DEVICE_EVENT",
      device_event: { event_id: `evt_${attribute}_${minute}`, event_time: at(minute), device_id: "dev_001", location_id: "loc_001",
        component: "main", capability: "sensorCapability", attribute, value, state_change: true } } }])}` } }, (value) => value));
}

const read = (store: DeviceStore, ...args: Parameters<typeof inventory>) =>
  store.observeAdvancedInventorySnapshot(inventory(...args), { authoritativeWholeSnapshot: true });

describe("changes found by a full read that a live event should have delivered", () => {
  test("reports a door that opened without an event, once", () => {
    const store = new DeviceStore();
    expect(read(store, "contact", "closed", 1)).toEqual([]);
    live(store, "contact", "open", 2); live(store, "contact", "closed", 3);
    expect(read(store, "contact", "closed", 3)).toEqual([]);
    expect(read(store, "contact", "open", 5)).toEqual([Date.parse(at(5))]);
    expect(read(store, "contact", "open", 5)).toEqual([]);
  });
  test("a newer time with the same value is not a missed change", () => {
    const store = new DeviceStore();
    live(store, "contact", "closed", 1);
    expect(read(store, "contact", "closed", 4)).toEqual([]);
  });
  test("other attributes count only after they were delivered live", () => {
    const store = new DeviceStore();
    live(store, "contact", "closed", 1);
    read(store, "firmwareNote", "a", 1);
    expect(read(store, "firmwareNote", "b", 3)).toEqual([]);
    live(store, "firmwareNote", "c", 4);
    expect(read(store, "firmwareNote", "d", 6)).toEqual([Date.parse(at(6))]);
  });
  test("a location that never delivered an event gives no evidence", () => {
    const store = new DeviceStore();
    read(store, "contact", "closed", 1, "loc_002");
    expect(read(store, "contact", "open", 3, "loc_002")).toEqual([]);
  });
});
