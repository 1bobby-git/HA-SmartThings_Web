import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
  EventDeduplicator,
  createEventIdentity,
  extractDeviceEventIdentity,
  type EventIdentityInput
} from "../../src/inspector/event-deduplicator.js";

interface FixtureDelivery {
  data: {
    device_event: {
      event_id: string;
      device_id: string;
      location_id: string;
      component: string;
      capability: string;
      attribute: string;
      state_change: boolean;
    };
  };
}

interface DuplicateFixture {
  fixture_deliveries: FixtureDelivery[];
  expected_unique_events: number;
}

const fixture = JSON.parse(
  readFileSync("protocol/fixtures/2026-08-20-device-event-duplicate.sanitized.json", "utf8")
) as DuplicateFixture;

function identityInput(delivery: FixtureDelivery): EventIdentityInput {
  const event = delivery.data.device_event;
  return {
    eventId: event.event_id,
    deviceId: event.device_id,
    locationId: event.location_id,
    component: event.component,
    capability: event.capability,
    attribute: event.attribute,
    stateChange: event.state_change
  };
}

describe("EventDeduplicator", () => {
  test("extracts identity fields from sanitized real fixture deliveries", () => {
    expect(extractDeviceEventIdentity(fixture.fixture_deliveries[0])).toMatchObject({
      eventId: "evt_001",
      deviceId: "dev_001",
      locationId: "loc_001",
      component: "main",
      capability: "fineDustSensor",
      attribute: "fineDustLevel",
      stateChange: true
    });
    expect(extractDeviceEventIdentity({ data: { event_type: "CONTROL_EVENT" } })).toBeNull();
  });

  test("collapses three sanitized deliveries from one real event ID into one logical event", () => {
    let now = 1_000;
    const dedupe = new EventDeduplicator({ ttlMs: 60_000, maxEntries: 100, now: () => now });

    const results = fixture.fixture_deliveries.map((delivery) => {
      now += 1;
      return dedupe.observe(identityInput(delivery));
    });

    expect(results.filter((result) => !result.duplicate)).toHaveLength(fixture.expected_unique_events);
    expect(results.map((result) => result.occurrence)).toEqual([1, 2, 3]);
    expect(new Set(results.map((result) => result.key))).toHaveLength(1);
  });

  test("uses a deterministic canonical hash when eventId is unavailable", () => {
    const first = createEventIdentity({
      deviceId: "dev_001",
      locationId: "loc_001",
      component: "main",
      capability: "contactSensor",
      attribute: "contact",
      stateChange: true,
      payloadHash: "payload_hash_001"
    });
    const same = createEventIdentity({
      payloadHash: "payload_hash_001",
      stateChange: true,
      attribute: "contact",
      capability: "contactSensor",
      component: "main",
      locationId: "loc_001",
      deviceId: "dev_001"
    });
    const different = createEventIdentity({
      deviceId: "dev_001",
      locationId: "loc_001",
      component: "main",
      capability: "contactSensor",
      attribute: "contact",
      stateChange: true,
      payloadHash: "payload_hash_002"
    });

    expect(first.source).toBe("fingerprint");
    expect(first.key).toBe(same.key);
    expect(first.key).not.toBe(different.key);
  });

  test("accepts an event again after TTL and keeps the journal bounded", () => {
    let now = 0;
    const dedupe = new EventDeduplicator({ ttlMs: 10, maxEntries: 2, now: () => now });

    expect(dedupe.observe({ eventId: "evt_001" }).duplicate).toBe(false);
    now = 5;
    expect(dedupe.observe({ eventId: "evt_001" }).duplicate).toBe(true);
    now = 11;
    expect(dedupe.observe({ eventId: "evt_001" }).duplicate).toBe(false);
    dedupe.observe({ eventId: "evt_002" });
    dedupe.observe({ eventId: "evt_003" });

    expect(dedupe.size).toBe(2);
  });

  test("drops the oldest events first, by first sighting, when the journal is full", () => {
    let now = 0;
    const dedupe = new EventDeduplicator({ ttlMs: 60_000, maxEntries: 3, now: () => now });
    for (const eventId of ["evt_001", "evt_002", "evt_003"]) {
      now += 1;
      dedupe.observe({ eventId });
    }
    now += 1;
    // A repeat does not make the event younger.
    expect(dedupe.observe({ eventId: "evt_001" })).toMatchObject({ duplicate: true, occurrence: 2 });
    dedupe.observe({ eventId: "evt_004" });
    expect(dedupe.size).toBe(3);
    expect(dedupe.observe({ eventId: "evt_002" }).duplicate).toBe(true);
    expect(dedupe.observe({ eventId: "evt_003" }).duplicate).toBe(true);
    expect(dedupe.observe({ eventId: "evt_001" }).duplicate).toBe(false);
  });

  test("expires exactly the entries whose TTL passed", () => {
    let now = 0;
    const dedupe = new EventDeduplicator({ ttlMs: 100, maxEntries: 1_000, now: () => now });
    for (let index = 0; index < 50; index += 1) {
      now = index;
      dedupe.observe({ eventId: `evt_${index}` });
    }
    now = 124;
    expect(dedupe.observe({ eventId: "evt_25" }).duplicate).toBe(true);
    expect(dedupe.size).toBe(25);
    expect(dedupe.observe({ eventId: "evt_24" }).duplicate).toBe(false);
  });

  test("a backwards clock step never reports a known event as new", () => {
    let now = 1_000_000;
    const dedupe = new EventDeduplicator({ ttlMs: 1_000, maxEntries: 100, now: () => now });
    dedupe.observe({ eventId: "evt_001" });
    now -= 500_000;
    dedupe.observe({ eventId: "evt_002" });
    now += 900;
    expect(dedupe.observe({ eventId: "evt_001" }).duplicate).toBe(true);
    expect(dedupe.observe({ eventId: "evt_002" }).duplicate).toBe(true);
  });

  test("does not walk a full journal for every event", () => {
    let now = 0;
    const dedupe = new EventDeduplicator({ ttlMs: 600_000, maxEntries: 100_000, now: () => now });
    for (let index = 0; index < 20_000; index += 1) dedupe.observe({ eventId: `evt_${index}` });
    const original = Map.prototype[Symbol.iterator];
    let visited = 0;
    Map.prototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
      const iterator = original.call(this);
      const next = iterator.next.bind(iterator);
      iterator.next = () => { visited += 1; return next(); };
      return iterator;
    } as typeof original;
    try {
      for (let index = 0; index < 100; index += 1) {
        now += 1;
        dedupe.observe({ eventId: `evt_new_${index}` });
      }
    } finally {
      Map.prototype[Symbol.iterator] = original;
    }
    expect(visited).toBeGreaterThan(0);
    expect(visited).toBeLessThanOrEqual(200);
    expect(dedupe.size).toBe(20_100);
  });
});
