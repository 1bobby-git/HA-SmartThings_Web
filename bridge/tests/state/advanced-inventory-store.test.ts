import { describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DeviceStore } from "../../src/state/device-store.js";

describe("DeviceStore Advanced primary inventory", () => {
  test("ignores undated Advanced OFFLINE health", () => {
    const store = new DeviceStore();

    store.observeAdvancedDeviceSnapshot({
      items: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          health: { state: "OFFLINE" },
          components: []
        }
      ]
    });

    expect(store.snapshot().devices[0]).toMatchObject({ id: "dev_001", online: true });
    expect(store.snapshot().devices[0]).not.toHaveProperty("healthUpdatedAt");
  });

  test("applies a newer dated Advanced OFFLINE from lastUpdatedDate", () => {
    const store = new DeviceStore();
    store.observeAdvancedDeviceSnapshot({
      items: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          healthState: {
            state: "ONLINE",
            lastUpdatedDate: "2026-09-01T00:01:00.000Z"
          },
          components: []
        }
      ]
    });

    store.observeAdvancedDeviceSnapshot({
      items: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          healthState: {
            state: "OFFLINE",
            lastUpdatedDate: "2026-09-01T00:02:00.000Z"
          },
          components: []
        }
      ]
    });

    expect(store.snapshot().devices[0]).toMatchObject({
      online: false,
      healthUpdatedAt: "2026-09-01T00:02:00.000Z"
    });
  });

  test("keeps newer successful status evidence over older Advanced health", () => {
    const store = new DeviceStore();
    store.observeAdvancedDeviceSnapshot({
      items: [{ deviceId: "dev_001", locationId: "loc_001", components: [] }]
    });
    store.observeOnlineEvidence("dev_001", Date.parse("2026-09-01T00:03:00.000Z"));

    store.observeAdvancedDeviceSnapshot({
      items: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          healthState: {
            state: "OFFLINE",
            lastUpdatedDate: "2026-09-01T00:02:00.000Z"
          },
          components: []
        }
      ]
    });

    expect(store.snapshot().devices[0]).toMatchObject({
      online: true,
      healthUpdatedAt: "2026-09-01T00:03:00.000Z"
    });
  });

  test("merges Advanced locations, rooms, and devices without changing canonical keys", () => {
    const store = new DeviceStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [{ roomId: "identifier_room", locationId: "loc_001", name: "Living room" }],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            roomId: "identifier_room",
            label: "Safe plug",
            deviceType: "ZIGBEE",
            healthState: "ONLINE",
            status: {
              components: {
                main: { switch: { switch: { value: "on", timestamp: "2026-08-31T00:00:00Z" } } }
              }
            }
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );

    expect(store.snapshot()).toMatchObject({
      locations: [{ id: "loc_001", name: "Home" }],
      rooms: [{ id: "identifier_room", locationId: "loc_001", name: "Living room" }],
      devices: [
        {
          id: "dev_001",
          locationId: "loc_001",
          roomId: "identifier_room",
          name: "Safe plug",
          type: "ZIGBEE"
        }
      ]
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(store.snapshot().devices[0]?.states[0]?.source).toBe("ADVANCED_SNAPSHOT");
  });

  test("uses later Advanced topology metadata for the same IDs without duplicating devices", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Old home" }],
      rooms: [],
      devices: [{ deviceId: "dev_001", locationId: "loc_001", label: "Old name" }]
    });
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [{ deviceId: "dev_001", locationId: "loc_001", label: "Safe plug" }]
    });

    expect(store.snapshot().locations).toEqual([{ id: "loc_001", name: "Home" }]);
    expect(store.snapshot().devices).toHaveLength(1);
    expect(store.snapshot().devices[0]?.name).toBe("Safe plug");
  });

  test("retains capability versions for command schema lookup without changing public IDs", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          components: [
            {
              id: "identifier_main",
              capabilities: [{ id: "identifier_switchLevel", version: 3 }],
            },
          ],
        },
      ],
    });

    expect(
      store.capabilityVersion("dev_001", "identifier_main", "identifier_switchLevel")
    ).toBe(3);
    expect(store.snapshot().devices[0]?.id).toBe("dev_001");
  });

  test("returns sorted alias-only capability bindings including command-only component roles", () => {
    const store = new DeviceStore({
      normalizeAdvancedAlias: (kind, value) => {
        if (kind === "identifier") return value.replace(/^raw_/, "identifier_");
        return value;
      }
    });
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          components: [
            {
              id: "raw_speaker",
              componentRole: "main",
              capabilities: [{ id: "raw_speechSynthesis", version: 1 }]
            },
            {
              id: "raw_aux",
              componentRole: "speaker",
              capabilities: [{ id: "raw_audioNotification", version: 2 }]
            }
          ],
          status: { components: {} }
        }
      ]
    });

    const bindings = store.capabilityBindings("dev_001");

    expect(bindings).toEqual([
      {
        component: "identifier_aux",
        componentRole: "speaker",
        capability: "identifier_audioNotification",
        version: 2
      },
      {
        component: "identifier_speaker",
        componentRole: "main",
        capability: "identifier_speechSynthesis",
        version: 1
      }
    ]);
    bindings[0]!.component = "mutated";
    expect(store.capabilityBindings("dev_001")[0]?.component).toBe("identifier_aux");
  });

  test("clears command-only capability bindings removed by a later authoritative Advanced row", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            components: [
              {
                id: "identifier_speaker",
                componentRole: "main",
                capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
              }
            ]
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );
    expect(store.capabilityBindings("dev_001")).toHaveLength(1);

    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [{ deviceId: "dev_001", locationId: "loc_001", components: [] }]
      },
      { authoritativeWholeSnapshot: true }
    );

    expect(store.capabilityBindings("dev_001")).toEqual([]);
  });

  test("replaces component roles from a later authoritative Advanced row", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            components: [
              {
                id: "identifier_speaker",
                componentRole: "speaker",
                capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
              }
            ]
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );

    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            components: [
              {
                id: "identifier_speaker",
                componentRole: "main",
                capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
              }
            ]
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );

    expect(store.capabilityBindings("dev_001")).toEqual([
      {
        component: "identifier_speaker",
        componentRole: "main",
        capability: "identifier_speechSynthesis",
        version: 1
      }
    ]);
  });

  test("preserves capability bindings across partial status-only Advanced rows", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            components: [
              {
                id: "identifier_speaker",
                componentRole: "main",
                capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
              }
            ]
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );

    store.observeAdvancedDeviceSnapshot({
      items: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          status: {
            components: {
              identifier_main: {
                identifier_switch: {
                  switch: {
                    value: "on",
                    timestamp: "2026-09-01T02:21:20.000Z"
                  }
                }
              }
            }
          }
        }
      ]
    });

    expect(store.capabilityBindings("dev_001")).toEqual([
      {
        component: "identifier_speaker",
        componentRole: "main",
        capability: "identifier_speechSynthesis",
        version: 1
      }
    ]);
  });

  test("does not restore capability bindings from normalized inventory persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-capability-bindings-"));
    const sqlitePath = join(root, "bridge.sqlite");
    let first: DeviceStore | undefined;
    let second: DeviceStore | undefined;
    try {
      first = new DeviceStore({ sqlitePath });
      first.observeAdvancedInventorySnapshot(
        {
          locations: [{ locationId: "loc_001", name: "Home" }],
          rooms: [],
          devices: [
            {
              deviceId: "dev_001",
              locationId: "loc_001",
              components: [
                {
                  id: "identifier_speaker",
                  componentRole: "main",
                  capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
                }
              ]
            }
          ]
        },
        { authoritativeWholeSnapshot: true }
      );
      expect(first.capabilityBindings("dev_001")).toHaveLength(1);
      first.close();
      first = undefined;

      second = new DeviceStore({ sqlitePath });
      expect(second.capabilityBindings("dev_001")).toEqual([]);
      second.observeAdvancedInventorySnapshot(
        {
          locations: [{ locationId: "loc_001", name: "Home" }],
          rooms: [],
          devices: [
            {
              deviceId: "dev_001",
              locationId: "loc_001",
              components: [
                {
                  id: "identifier_speaker",
                  componentRole: "main",
                  capabilities: [{ id: "identifier_speechSynthesis", version: 1 }]
                }
              ]
            }
          ]
        },
        { authoritativeWholeSnapshot: true }
      );
      expect(second.capabilityBindings("dev_001")).toHaveLength(1);
      second.close();
      second = undefined;
    } finally {
      first?.close();
      second?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps allowlisted hub facts on hub devices", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [{
        deviceId: "dev_001", locationId: "loc_001", type: "HUB",
        hub: { firmwareVersion: "000.057.00010", hubData: {
          hardwareType: "V3_HUB", zigbeeChannel: 20, serialNumber: "SERIAL", macAddress: "aa:bb:cc:dd:ee:ff",
          zigbeeRadioEnabled: true, zigbeeRadioFunctional: true } }
      }]
    });
    const device = store.snapshot().devices[0]!;
    expect(device.advanced?.hub).toEqual({
      firmwareVersion: "000.057.00010", hardwareType: "V3_HUB", zigbeeChannel: 20, zigbeeRadio: "ok"
    });
    expect(JSON.stringify(device)).not.toContain("SERIAL");
    store.close();
  });

  test("retains redacted Advanced relationship and classification metadata", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot({
      locations: [{ locationId: "loc_001", name: "Home" }],
      rooms: [],
      devices: [
        {
          deviceId: "dev_001",
          locationId: "loc_001",
          ownerId: "identifier_owner",
          profileId: "identifier_profile",
          presentationId: "identifier_presentation",
          parentDeviceId: "dev_parent",
          childDevices: [{ deviceId: "dev_child" }],
          hubId: "dev_hub",
          driverId: "identifier_driver",
          executionContext: "LOCAL",
          restricted: true,
          deviceType: "GROUP",
          preferences: { thermostatScale: "C", secretToken: "redacted" }
        }
      ]
    });

    expect(store.snapshot().devices[0]).toMatchObject({
      id: "dev_001",
      advanced: {
        ownerId: "identifier_owner",
        profileId: "identifier_profile",
        presentationId: "identifier_presentation",
        parentDeviceId: "dev_parent",
        childDeviceIds: ["dev_child"],
        hubId: "dev_hub",
        driverId: "identifier_driver",
        executionContext: "LOCAL",
        restricted: true,
        group: true,
        preferenceKeys: ["secretToken", "thermostatScale"]
      }
    });
  });

  test("preserves Advanced relationships across targeted status-only refreshes", () => {
    const store = new DeviceStore();
    store.observeAdvancedInventorySnapshot(
      {
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_parent",
            locationId: "loc_001",
            childDevices: [{ deviceId: "dev_child" }, { deviceId: "dev_other" }],
            components: []
          }
        ]
      },
      { authoritativeWholeSnapshot: true }
    );

    store.observeAdvancedDeviceSnapshot(
      {
        items: [
          {
            deviceId: "dev_parent",
            locationId: "loc_001",
            status: {
              components: {
                identifier_main: {
                  identifier_switch: {
                    switch: {
                      value: "on",
                      timestamp: "2026-09-01T02:21:20.000Z"
                    }
                  }
                }
              }
            }
          }
        ]
      },
      { source: "COMMAND_STATUS_RECHECK" }
    );

    expect(store.snapshot().devices[0]?.advanced?.childDeviceIds).toEqual([
      "dev_child",
      "dev_other"
    ]);
  });

  test("restores redacted Advanced metadata from normalized inventory persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-advanced-metadata-"));
    const sqlitePath = join(root, "bridge.sqlite");
    let first: DeviceStore | undefined;
    let second: DeviceStore | undefined;
    try {
      first = new DeviceStore({ sqlitePath });
      first.observeAdvancedInventorySnapshot({
        locations: [{ locationId: "loc_001", name: "Home" }],
        rooms: [],
        devices: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            ownerId: "identifier_owner",
            parentDeviceId: "dev_parent",
            restricted: true
          }
        ]
      });
      first.close();
      first = undefined;

      second = new DeviceStore({ sqlitePath });
      expect(second.snapshot().devices[0]?.advanced).toEqual({
        ownerId: "identifier_owner",
        parentDeviceId: "dev_parent",
        restricted: true
      });
      second.close();
      second = undefined;
    } finally {
      first?.close();
      second?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("persists an exact learned component-to-child mapping across restarts", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-component-child-map-"));
    const sqlitePath = join(root, "bridge.sqlite");
    let first: DeviceStore | undefined;
    let second: DeviceStore | undefined;
    try {
      first = new DeviceStore({ sqlitePath });
      first.rememberComponentChildMappings("dev_parent", [
        { component: "identifier_switch2", childDeviceId: "dev_child" },
        { component: "identifier_switch3", childDeviceId: "dev_other" }
      ]);
      first.close();
      first = undefined;

      second = new DeviceStore({ sqlitePath });
      expect(Object.fromEntries(second.componentChildMappings("dev_parent") ?? [])).toEqual({
        identifier_switch2: "dev_child",
        identifier_switch3: "dev_other"
      });
      second.close();
      second = undefined;
    } finally {
      first?.close();
      second?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
