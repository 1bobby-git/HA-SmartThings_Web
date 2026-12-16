import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  REQUIRED_SNAPSHOT_CATEGORIES,
  SnapshotDetector
} from "../../src/inspector/snapshot-detector.js";

interface CorrelationFixture {
  required_categories: string[];
  correlations: Array<{
    ack_id: string;
    request_event: string;
    request_query: string;
    request_keys: string[];
    response_category: string;
    response_count: number;
    response_item_keys: string[];
    response_keys?: string[];
  }>;
}

const fixture = JSON.parse(
  readFileSync("protocol/fixtures/2026-08-20-snapshot-ack-correlations.sanitized.json", "utf8")
) as CorrelationFixture;

describe("SnapshotDetector", () => {
  test("correlates all six sanitized real request/ACK categories into a complete snapshot", () => {
    const detector = new SnapshotDetector();

    for (const correlation of fixture.correlations) {
      const ackId = Number(correlation.ack_id.split("_")[1]);
      detector.observeSentFrame(
        `42${ackId}${JSON.stringify([
          correlation.request_event,
          correlation.request_query,
          buildItem(correlation.request_keys)
        ])}`
      );
      const response = buildResponse(correlation);
      expect(
        detector.observeReceivedFrame(`43${ackId}${JSON.stringify([null, response])}`)
      ).toEqual({
        kind: "snapshot",
        requestEvent: correlation.request_event,
        category: correlation.response_category,
        count: correlation.response_count
      });
    }

    expect(REQUIRED_SNAPSHOT_CATEGORIES).toEqual(fixture.required_categories);
    expect(detector.snapshot()).toEqual({
      complete: true,
      categories: {
        locations: 2,
        rooms: 9,
        device_cards: 205,
        device_states: 1557,
        device_health: 212,
        scenes: 4
      },
      pendingRequests: 0
    });
  });

  test("stays incomplete when a category is missing and ignores unmatched ACKs", () => {
    const detector = new SnapshotDetector();
    const first = fixture.correlations[0];
    if (!first) throw new Error("fixture missing correlation");
    const ackId = 1;

    expect(detector.observeReceivedFrame(`43${ackId}${JSON.stringify([null, buildResponse(first)])}`)).toBeNull();
    detector.observeSentFrame(
      `42${ackId}${JSON.stringify([
        first.request_event,
        first.request_query,
        buildItem(first.request_keys)
      ])}`
    );
    detector.observeReceivedFrame(`43${ackId}${JSON.stringify([null, buildResponse(first)])}`);

    expect(detector.snapshot().complete).toBe(false);
  });

  test("does not let the same ACK id on another websocket consume a pending snapshot request", () => {
    const detector = new SnapshotDetector();

    detector.observeSentFrame('421["find","api/room",{}]', "keeper");
    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ actions: null, dateCreated: null, name: null }]])}`,
        "detail"
      )
    ).toBeNull();
    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`,
        "keeper"
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "rooms", count: 1 });

    expect(detector.snapshot()).toMatchObject({
      categories: { rooms: 1 },
      pendingRequests: 0
    });
  });

  test("keeps independent pending snapshot requests with the same ACK id on separate websockets", () => {
    const detector = new SnapshotDetector();

    detector.observeSentFrame('421["find","api/room",{}]', "keeper");
    detector.observeSentFrame('421["find","api/scene",{}]', "detail");

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ actions: null, dateCreated: null, name: null }]])}`,
        "detail"
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "scenes", count: 1 });
    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`,
        "keeper"
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "rooms", count: 1 });
  });

  test("keeps the largest category count and can reset for a reconnect epoch", () => {
    const detector = new SnapshotDetector();
    const locations = fixture.correlations.find((entry) => entry.response_category === "locations");
    if (!locations) throw new Error("fixture missing locations");

    detector.observeSentFrame('421["find","api/location",{}]');
    detector.observeReceivedFrame(`431${JSON.stringify([null, buildResponse(locations)])}`);
    detector.observeSentFrame('422["find","api/location",{}]');
    detector.observeReceivedFrame(`432${JSON.stringify([null, [buildItem(locations.response_item_keys)]])}`);
    expect(detector.snapshot().categories.locations).toBe(2);

    detector.reset();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test("treats known empty snapshot responses as observed categories", () => {
    const detector = new SnapshotDetector();
    const emptyResponses = [
      ["api/location", []],
      ["api/room", []],
      ["api/device", { data: [] }],
      ["api/device/status", []],
      ["api/device/health", []],
      ["api/scene", []]
    ] as const;

    emptyResponses.forEach(([queryName, response], index) => {
      const ackId = index + 1;
      detector.observeSentFrame(`42${ackId}${JSON.stringify(["find", queryName, {}])}`);
      expect(
        detector.observeReceivedFrame(`43${ackId}${JSON.stringify([null, response])}`)
      ).toMatchObject({ kind: "snapshot", count: 0 });
    });

    expect(detector.snapshot()).toEqual({
      complete: true,
      categories: {
        locations: 0,
        rooms: 0,
        device_cards: 0,
        device_states: 0,
        device_health: 0,
        scenes: 0
      },
      pendingRequests: 0
    });
  });

  test("does not classify mixed partial array records by their unioned keys", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/unknown",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null }, { locationId: null }]])}`
      )
    ).toBeNull();
    expect(detector.snapshot().categories).toEqual({});
  });

  test("does not infer an empty category without a known request query", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/unknown",{}]');

    expect(detector.observeReceivedFrame('431[null,[]]')).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test("does not accept snapshot-shaped ACKs from unrecognized requests", () => {
    const detector = new SnapshotDetector();
    const roomResponse = [{ roomId: null, locationId: null }];

    detector.observeSentFrame('421["get","not-a-snapshot",{}]');
    detector.observeSentFrame('422["find","api/unknown",{}]');

    expect(detector.observeReceivedFrame(`431${JSON.stringify([null, roomResponse])}`)).toBeNull();
    expect(detector.observeReceivedFrame(`432${JSON.stringify([null, roomResponse])}`)).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test("does not let unrecognized requests evict a pending snapshot correlation", () => {
    const detector = new SnapshotDetector({ maxPendingRequests: 1 });
    detector.observeSentFrame('421["find","api/room",{}]');
    detector.observeSentFrame('422["get","not-a-snapshot",{}]');

    expect(detector.snapshot().pendingRequests).toBe(1);
    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`
      )
    ).toMatchObject({ kind: "snapshot", category: "rooms", count: 1 });
  });

  test("does not classify partial device-card records by their unioned keys", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/unknown",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, { data: [{ type: null }, { basic: null }] }])}`
      )
    ).toBeNull();
    expect(detector.snapshot().categories).toEqual({});
  });

  test("emits protocol_changed when a known request hint conflicts with a non-empty response shape", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/scene",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`
      )
    ).toEqual({ kind: "protocol_changed", surface: "snapshot:scenes:response_shape" });
    expect(detector.snapshot().categories).toEqual({});
  });

  test("ignores a standard Feathers request error without declaring a protocol change", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device/status",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([
          {
            name: "BadRequest",
            message: "request failed",
            code: 400,
            className: "bad-request",
            data: {}
          }
        ])}`
      )
    ).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test.each([404])(
    "surfaces HTTP %i-shaped snapshot errors as protocol changes",
    (code) => {
      const detector = new SnapshotDetector();
      detector.observeSentFrame('421["find","api/device/status",{}]');

      expect(
        detector.observeReceivedFrame(
          `431${JSON.stringify([
            {
              name: code === 404 ? "NotFound" : "GeneralError",
              message: "request failed",
              code,
              className: code === 404 ? "not-found" : "general-error",
              data: {}
            }
          ])}`
        )
      ).toEqual({
        kind: "protocol_changed",
        surface: "snapshot:device_states:response_shape"
      });
      expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
    }
  );

  test("ignores a standard Feathers 500 snapshot error without declaring a protocol change", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device/status",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([
          {
            name: "GeneralError",
            message: "Rejected HTTP Response",
            code: 500,
            className: "general-error",
            data: { status: 500 }
          }
        ])}`
      )
    ).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test("accepts an empty device-card response as an authoritative zero-device snapshot", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(detector.observeReceivedFrame("431[null,[]]")).toEqual({
      kind: "snapshot",
      requestEvent: "find",
      category: "device_cards",
      count: 0
    });
    expect(detector.snapshot()).toEqual({
      complete: false,
      categories: { device_cards: 0 },
      pendingRequests: 0
    });
  });

  test("consumes an exact null device ACK without observing a device-card snapshot", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]', "keeper");

    expect(detector.observeReceivedFrame("431[null,null]", "detail")).toBeNull();
    expect(detector.snapshot().pendingRequests).toBe(1);
    expect(detector.observeReceivedFrame("431[null,null]", "keeper")).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });

    // A repeated ACK cannot consume a later request with another id.
    detector.observeSentFrame('422["find","api/device",{}]', "keeper");
    expect(detector.observeReceivedFrame("431[null,null]", "keeper")).toBeNull();
    expect(detector.snapshot().pendingRequests).toBe(1);
    expect(detector.observeReceivedFrame("432[null,{\"data\":[]}]", "keeper")).toEqual({
      kind: "snapshot", requestEvent: "find", category: "device_cards", count: 0
    });
  });

  test("null device ACKs before and after a valid response preserve the observed count", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');
    expect(detector.observeReceivedFrame("431[null,null]")).toBeNull();

    detector.observeSentFrame('422["find","api/device",{}]');
    expect(detector.observeReceivedFrame(
      '432[null,{"data":[{"basic":{"deviceId":"device-1","locationId":"location-1"}}]}]'
    )).toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 1 });

    detector.observeSentFrame('423["find","api/device",{}]');
    expect(detector.observeReceivedFrame("433[null,null]")).toBeNull();
    expect(detector.snapshot()).toEqual({
      complete: false, categories: { device_cards: 1 }, pendingRequests: 0
    });
  });

  test.each([
    ["[null]", "device_cards"],
    ["[null,{}]", "device_cards"],
    ["[null,null,null]", "device_cards"],
    ["[null,null]", "rooms"]
  ])("keeps malformed ACK %s for %s on the response-shape path", (ack, category) => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame(`421${JSON.stringify(["find", category === "rooms" ? "api/room" : "api/device", {}])}`);
    expect(detector.observeReceivedFrame(`431${ack}`)).toEqual({
      kind: "protocol_changed", surface: `snapshot:${category}:response_shape`
    });
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });

  test("accepts device cards in a direct array response", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ type: "device", basic: { deviceId: "device-1", locationId: "location-1" } }]])}`
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 1 });
  });

  test("accepts device cards without a type when a card section identifies the device", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, { data: [{ cloud: { deviceId: "device-1", locationId: "location-1" } }] }])}`
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 1 });
  });

  test("rejects an unidentifiable device card without a type", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(
      detector.observeReceivedFrame(`431${JSON.stringify([null, { data: [{ basic: {} }] }])}`)
    ).toEqual({ kind: "protocol_changed", surface: "snapshot:device_cards:response_shape" });
  });

  test("accepts a single device card in a data object", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, { data: { basic: { deviceId: "device-1", locationId: "location-1" } } }])}`
      )
    ).toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 1 });
  });

  test("rejects a mixed device-card list with one unidentifiable card", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(detector.observeReceivedFrame(
      `431${JSON.stringify([null, { data: [
        { basic: { deviceId: "device-1", locationId: "location-1" } },
        { basic: {} }
      ] }])}`
    )).toEqual({ kind: "protocol_changed", surface: "snapshot:device_cards:response_shape" });
  });

  test("skips a typed card with no device section beside identifiable cards (issue #125)", () => {
    const cards = [
      { type: "device", cloud: { deviceId: "device-1", locationId: "location-1" } },
      { type: "device", basic: { deviceId: "device-2", locationId: "location-1" } },
      { type: "synthetic-placeholder" }
    ];
    for (const response of [[null, { data: cards, etag: "e", version: 1 }], [null, cards]]) {
      const detector = new SnapshotDetector();
      detector.observeSentFrame('421["find","api/device",{}]');

      expect(detector.observeReceivedFrame(`431${JSON.stringify(response)}`))
        .toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 2 });
      expect(detector.snapshot().categories).toEqual({ device_cards: 2 });
    }
  });

  test("rejects device-card lists made only of sectionless cards or with an untyped unknown card", () => {
    const responses = [
      [null, { data: [{ type: "synthetic-placeholder" }, { type: "synthetic-placeholder" }] }],
      [null, [{ type: "synthetic-placeholder" }]],
      [null, { data: { type: "synthetic-placeholder" } }],
      [null, { data: [
        { type: "device", basic: { deviceId: "device-1", locationId: "location-1" } },
        { unexpected: "synthetic-unknown-card" }
      ] }]
    ];
    for (const response of responses) {
      const detector = new SnapshotDetector();
      detector.observeSentFrame('421["find","api/device",{}]');

      expect(detector.observeReceivedFrame(`431${JSON.stringify(response)}`))
        .toEqual({ kind: "protocol_changed", surface: "snapshot:device_cards:response_shape" });
    }
  });

  test("rejects device cards when the request was for another category", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/room",{}]');

    expect(detector.observeReceivedFrame(
      `431${JSON.stringify([null, [{ basic: { deviceId: "device-1", locationId: "location-1" } }]])}`
    )).toEqual({ kind: "protocol_changed", surface: "snapshot:rooms:response_shape" });
  });

  test("keeps room classification when room records contain extra card-like fields", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/room",{}]');

    expect(detector.observeReceivedFrame(
      `431${JSON.stringify([null, [{
        roomId: "room-1", locationId: "location-1", type: "room", cloud: {}
      }]])}`
    )).toEqual({ kind: "snapshot", requestEvent: "find", category: "rooms", count: 1 });
  });

  test("keeps device-card classification when cards contain room fields", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(detector.observeReceivedFrame(
      `431${JSON.stringify([null, [{
        roomId: "room-1", locationId: "location-1", type: "device", cloud: {}
      }]])}`
    )).toEqual({ kind: "snapshot", requestEvent: "find", category: "device_cards", count: 1 });
  });

  test("does not skip an earlier invalid card section to accept a later one", () => {
    const detector = new SnapshotDetector();
    detector.observeSentFrame('421["find","api/device",{}]');

    expect(detector.observeReceivedFrame(
      `431${JSON.stringify([null, { data: [{
        basic: {},
        cloud: { deviceId: "device-1", locationId: "location-1" }
      }] }])}`
    )).toEqual({ kind: "protocol_changed", surface: "snapshot:device_cards:response_shape" });
  });

  test("keeps unrelated and unknown ACK traffic null even when it is snapshot-shaped", () => {
    const detector = new SnapshotDetector();

    expect(
      detector.observeReceivedFrame(
        `4399${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`
      )
    ).toBeNull();

    detector.observeSentFrame('421["find","api/unknown",{}]');
    expect(
      detector.observeReceivedFrame(
        `431${JSON.stringify([null, [{ roomId: null, locationId: null }]])}`
      )
    ).toBeNull();
    expect(detector.snapshot()).toEqual({ complete: false, categories: {}, pendingRequests: 0 });
  });
});

function buildResponse(correlation: CorrelationFixture["correlations"][number]): unknown {
  const items = Array.from({ length: correlation.response_count }, () =>
    buildItem(correlation.response_item_keys)
  );
  if (correlation.response_category === "device_cards") {
    return Object.fromEntries(
      (correlation.response_keys ?? ["data"]).map((key) => [key, key === "data" ? items : null])
    );
  }
  return items;
}

function buildItem(keys: string[]): Record<string, null> {
  return Object.fromEntries(keys.map((key) => [key, null] as const));
}
