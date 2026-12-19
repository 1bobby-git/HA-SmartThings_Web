import { describe, expect, test, vi } from "vitest";

import { DeviceStore } from "../../src/state/device-store.js";

const NULL_TS = "2026-12-19T00:00:00.000Z";

function store(): DeviceStore {
  return new DeviceStore({
    identifierRole: (value) => (value === "identifier_geolocation" ? "geolocation" : value === "identifier_main" ? "main" : undefined)
  });
}

function snapshot(target: DeviceStore, withGeolocation = true): void {
  target.observeAdvancedInventorySnapshot(
    {
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [
        {
          deviceId: "dev_tag",
          locationId: "loc_001",
          label: "Tag",
          status: {
            components: {
              identifier_main: withGeolocation
                ? {
                    identifier_geolocation: {
                      latitude: { value: null, timestamp: NULL_TS },
                      longitude: { value: null, timestamp: NULL_TS }
                    },
                    identifier_battery: { battery: { value: 90, unit: "%", timestamp: NULL_TS } }
                  }
                : { identifier_battery: { battery: { value: 90, unit: "%", timestamp: NULL_TS } } }
            }
          }
        }
      ]
    },
    { authoritativeWholeSnapshot: true }
  );
}

const POSITION = {
  latitude: 37.1000001,
  longitude: 127.1000001,
  accuracy: 22.728,
  speed: 0,
  method: "wifi",
  lastUpdateTime: "2026-10-05T22:50:28.424Z",
  valid: false
};

function geolocationStates(target: DeviceStore): Record<string, unknown> {
  const device = target.snapshot().devices.find((item) => item.id === "dev_tag");
  return Object.fromEntries(
    (device?.states ?? [])
      .filter((state) => state.capabilityRole === "geolocation")
      .map((state) => [state.attribute, state.value])
  );
}

describe("DeviceStore Find geolocation", () => {
  test("lists geolocation devices and stores an older Find position on the existing states", () => {
    const target = store();
    snapshot(target);
    const listener = vi.fn();
    target.subscribe(listener);

    expect(target.geolocationDeviceIds()).toEqual(["dev_tag"]);
    expect(target.observeFindGeolocation("dev_tag", POSITION)).toBe(true);

    expect(geolocationStates(target)).toMatchObject({
      latitude: 37.1000001,
      longitude: 127.1000001,
      accuracy: 22.728,
      speed: 0,
      method: "wifi",
      lastUpdateTime: "2026-10-05T22:50:28.424Z",
      valid: false,
      heading: null
    });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "inventory" }));
    const latitude = target.snapshot().devices[0]?.states.find((state) => state.attribute === "latitude");
    expect(latitude).toMatchObject({ component: "identifier_main", capability: "identifier_geolocation", updatedAt: POSITION.lastUpdateTime });

    listener.mockClear();
    expect(target.observeFindGeolocation("dev_tag", POSITION)).toBe(false);
    expect(listener).not.toHaveBeenCalled();
  });

  test("a later snapshot with null geolocation keeps the known position", () => {
    const target = store();
    snapshot(target);
    target.observeFindGeolocation("dev_tag", POSITION);

    snapshot(target);

    expect(geolocationStates(target)).toMatchObject({ latitude: 37.1000001, longitude: 127.1000001 });
  });

  test("an older Find position never replaces a newer one", () => {
    const target = store();
    snapshot(target);
    target.observeFindGeolocation("dev_tag", POSITION);

    expect(target.observeFindGeolocation("dev_tag", {
      ...POSITION, latitude: 1.5, lastUpdateTime: "2026-01-01T00:00:00.000Z"
    })).toBe(false);
    expect(geolocationStates(target)).toMatchObject({ latitude: 37.1000001 });
  });

  test("ignores devices without the geolocation capability", () => {
    const target = store();
    snapshot(target, false);

    expect(target.geolocationDeviceIds()).toEqual([]);
    expect(target.observeFindGeolocation("dev_tag", POSITION)).toBe(false);
    expect(target.observeFindGeolocation("dev_unknown", POSITION)).toBe(false);
  });
});
