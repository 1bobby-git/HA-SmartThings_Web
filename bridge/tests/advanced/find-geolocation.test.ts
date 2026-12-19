import { describe, expect, test } from "vitest";

import { parseFindGeolocation } from "../../src/advanced/find-geolocation.js";

const NOW = 1_800_000_000_000;

function response(overrides: Record<string, unknown> = {}, item: Record<string, unknown> = {}): unknown {
  return {
    items: [
      {
        deviceId: "raw-tag-1",
        saGuid: "synthetic-sa",
        resultCode: "200",
        geolocations: [
          {
            nearby: true,
            d2dStatus: "bleScanned",
            onDemand: true,
            connectedUser: { id: "synthetic-user", name: "" },
            connectedDevice: { id: "synthetic-phone", name: "" },
            latitude: "37.1000001",
            longitude: "127.1000001",
            findNode: { host: "synthetic-host", version: "1" },
            method: "wifi",
            accuracy: "22.728",
            speed: "0.0",
            rssi: "-69",
            battery: "FULL",
            lastUpdateTime: 1_790_000_000_000,
            valid: false,
            exData: { lbaEnabled: false, mobileState: 1, reason: "onDemand", tagState: 3 },
            seData: { wifi: { bssid: "synthetic-bssid" } },
            ...overrides
          }
        ],
        ...item
      }
    ]
  };
}

describe("parseFindGeolocation", () => {
  test("keeps only the position fields and converts strings and epoch milliseconds", () => {
    const result = parseFindGeolocation(response(), "raw-tag-1", NOW);

    expect(result).toEqual({
      latitude: 37.1000001,
      longitude: 127.1000001,
      accuracy: 22.728,
      speed: 0,
      method: "wifi",
      lastUpdateTime: new Date(1_790_000_000_000).toISOString(),
      valid: false
    });
    expect(JSON.stringify(result)).not.toMatch(/synthetic|bleScanned|FULL|onDemand/u);
  });

  test("returns undefined instead of throwing for missing or unusable positions", () => {
    const cases: unknown[] = [
      null,
      "text",
      { items: "x" },
      response({}, { geolocations: [] }),
      response({}, { resultCode: "404" }),
      response({}, { deviceId: "another" }),
      response({ latitude: "abc" }),
      response({ latitude: "91" }),
      response({ longitude: 181 }),
      response({ latitude: "0", longitude: "0" }),
      response({ lastUpdateTime: undefined }),
      response({ lastUpdateTime: "1790000000000" }),
      response({ lastUpdateTime: NOW + 2 * 24 * 60 * 60 * 1000 })
    ];
    for (const value of cases) {
      expect(parseFindGeolocation(value, "raw-tag-1", NOW)).toBeUndefined();
    }
  });

  test("picks the newest of several positions and drops out-of-range optionals", () => {
    const value = response();
    const item = (value as { items: Array<{ geolocations: unknown[] }> }).items[0]!;
    item.geolocations.push({
      latitude: 35.5,
      longitude: 129.25,
      lastUpdateTime: 1_795_000_000_000,
      accuracy: -1,
      speed: "fast",
      heading: 400,
      method: "gps; drop table",
      valid: "yes"
    });

    expect(parseFindGeolocation(value, "raw-tag-1", NOW)).toEqual({
      latitude: 35.5,
      longitude: 129.25,
      lastUpdateTime: new Date(1_795_000_000_000).toISOString()
    });
  });
});
