import { describe, expect, test, vi } from "vitest";

import { DeviceDetailDiscovery, detailDiscoveryRestMs } from "../../src/browser/device-detail-discovery.js";
import type { BridgeInventory } from "../../src/state/device-store.js";

describe("DeviceDetailDiscovery", () => {
  test("inspects only devices whose detail controls have not been observed", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => inventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "Sensor",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" },
      roomName: "Living room"
    });
  });

  test("inspects devices that only have observed value controls", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => valueOnlyControlInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "거실창문센서",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" },
      roomName: "거실"
    });
  });

  test("skips devices whose detail controls are already complete, such as after a restart", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => actionableControlInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("idle");
    discovery.reset();
    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).not.toHaveBeenCalled();
  });

  test("an idle pass reads the inventory again only after a change or five minutes", async () => {
    let revision = 1;
    let nowMs = 0;
    let current = actionableControlInventory();
    const read = vi.fn(() => current);
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: read,
      revision: () => revision,
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      now: () => nowMs
    });

    for (let pass = 0; pass < 10; pass += 1) {
      expect(await discovery.runOne()).toBe("idle");
      nowMs += 15_000;
    }
    expect(read).toHaveBeenCalledTimes(1);

    // A new device is picked up on the very next pass.
    current = inventory();
    revision += 1;
    expect(await discovery.runOne()).toBe("inspected");
    expect(read).toHaveBeenCalledTimes(2);

    current = actionableControlInventory();
    expect(await discovery.runOne()).toBe("idle");
    nowMs += 299_999;
    expect(await discovery.runOne()).toBe("idle");
    expect(read).toHaveBeenCalledTimes(3);
    nowMs += 1;
    expect(await discovery.runOne()).toBe("idle");
    expect(read).toHaveBeenCalledTimes(4);
    discovery.reset();
    expect(await discovery.runOne()).toBe("idle");
    expect(read).toHaveBeenCalledTimes(5);
  });

  test("still inspects camera image devices whose detail controls are complete", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => completeCameraInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(1);
  });

  test("does not revisit incomplete devices after a restart once their attempts are exhausted", async () => {
    const store = memoryStore();
    let nowMs = 1_000;
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const create = () =>
      new DeviceDetailDiscovery({
        inventory: () => undiscoveredOnlyInventory(),
        inspector: { inspectDeviceDetails },
        canInspect: () => true,
        exhaustionStore: store,
        now: () => nowMs
      });

    const first = create();
    expect(await first.runOne()).toBe("inspected");
    expect(await first.runOne()).toBe("inspected");
    expect(await first.runOne()).toBe("idle");

    const restarted = create();
    expect(await restarted.runOne()).toBe("idle");
    restarted.reset();
    expect(await restarted.runOne()).toBe("idle");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(2);

    nowMs += 7 * 24 * 60 * 60 * 1_000;
    expect(await create().runOne()).toBe("inspected");
  });

  test("revisits an exhausted device when its name changes", async () => {
    const store = memoryStore();
    const inspectDeviceDetails = vi.fn(async () => undefined);
    let current = undiscoveredOnlyInventory();
    const create = () =>
      new DeviceDetailDiscovery({
        inventory: () => current,
        inspector: { inspectDeviceDetails },
        canInspect: () => true,
        exhaustionStore: store,
        now: () => 1_000
      });

    const first = create();
    await first.runOne();
    await first.runOne();
    current = {
      ...current,
      devices: current.devices.map((device) => ({ ...device, name: "Renamed sensor" }))
    };
    expect(await create().runOne()).toBe("inspected");
  });

  test("does not record a preempted visit as exhausted", async () => {
    const store = memoryStore();
    const inspectDeviceDetails = vi.fn(async () => {
      throw new Error("detail_discovery_preempted");
    });
    const discovery = new DeviceDetailDiscovery({
      inventory: () => undiscoveredOnlyInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 1,
      exhaustionStore: store,
      now: () => 1_000
    });

    expect(await discovery.runOne()).toBe("blocked");
    expect(store.load().size).toBe(0);
  });

  test("keeps inspecting camera image devices after a restart", async () => {
    const store = memoryStore();
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const create = () =>
      new DeviceDetailDiscovery({
        inventory: () => cameraInventory(),
        inspector: { inspectDeviceDetails },
        canInspect: () => true,
        exhaustionStore: store,
        now: () => 1_000
      });

    const first = create();
    await first.runOne();
    await first.runOne();
    expect(await create().runOne()).toBe("inspected");
  });

  test("does not treat a refresh-only control as completed discovery", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => refreshOnlyControlInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(2);
    expect(inspectDeviceDetails).toHaveBeenNthCalledWith(1, {
      deviceName: "Galaxy Home Mini",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" }
    });
  });

  test("keeps the bounded detail sweep active when a primary switch lacks its exact toggle", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => switchWithUnrelatedButtonInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 2
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(2);
  });

  test("stops inspecting once every pushed primary switch has an exact toggle", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => switchWithExactToggleInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).not.toHaveBeenCalled();
  });

  test("prioritizes refresh-worthy value-only devices over generic undiscovered devices", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => mixedDiscoveryPriorityInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "거실창문센서",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" },
      roomName: "거실"
    });
  });

  test("prioritizes complete contact battery signal metrics devices first", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => tieredRefreshPriorityInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "거실창문센서",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" },
      roomName: "거실"
    });
  });

  test("prioritizes camera image devices before the general detail sweep", async () => {
    const inspected: string[] = [];
    const inspectDeviceDetails = vi.fn(async ({ deviceName }: { deviceName: string }) => {
      inspected.push(deviceName);
    });
    const discovery = new DeviceDetailDiscovery({
      inventory: () => valueThenCameraInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 1
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("inspected");
    expect(inspected).toEqual(["Home camera", "거실창문센서"]);
  });

  test("rests four times as long as a visit took, at most five minutes", () => {
    expect(detailDiscoveryRestMs(0)).toBe(0);
    expect(detailDiscoveryRestMs(-5)).toBe(0);
    expect(detailDiscoveryRestMs(3_000)).toBe(12_000);
    expect(detailDiscoveryRestMs(20_000)).toBe(80_000);
    expect(detailDiscoveryRestMs(200_000)).toBe(300_000);
  });

  test.each([
    { visitMs: 3_000, visitsPerHour: 240 },
    { visitMs: 8_000, visitsPerHour: 80 },
    { visitMs: 20_000, visitsPerHour: 35 }
  ])("keeps page visits of $visitMs ms to a fifth of the time", async ({ visitMs, visitsPerHour }) => {
    const sweep = pacedSweep({ visitMs });
    const visits = await sweep.runFor(60 * 60 * 1_000);

    expect(visits.length * visitMs / (60 * 60 * 1_000)).toBeLessThanOrEqual(0.2);
    expect(visits).toHaveLength(visitsPerHour);
  });

  test("a failed or interrupted visit also earns a rest, and the interrupted one keeps its attempt", async () => {
    let nowMs = 0;
    let message = "command_target_not_found";
    const inspectDeviceDetails = vi.fn(async () => {
      nowMs += 10_000;
      if (message) throw new Error(message);
    });
    const discovery = new DeviceDetailDiscovery({
      inventory: () => undiscoveredOnlyInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      restAfterVisitMs: detailDiscoveryRestMs,
      now: () => nowMs
    });

    expect(await discovery.runOne()).toBe("failed");
    expect(discovery.lastVisit()).toEqual({ durationMs: 10_000, restMs: 40_000 });
    nowMs += 39_999;
    expect(await discovery.runOne()).toBe("resting");
    nowMs += 1;
    message = "detail_discovery_preempted";
    expect(await discovery.runOne()).toBe("blocked");
    expect(await discovery.runOne()).toBe("resting");
    nowMs += 40_000;
    message = "";
    expect(await discovery.runOne()).toBe("inspected");
    nowMs += 40_000;
    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(3);
  });

  test("a browser restart does not cut a rest short", async () => {
    const sweep = pacedSweep({ visitMs: 10_000 });
    expect(await sweep.discovery.runOne()).toBe("inspected");
    sweep.discovery.reset();
    expect(await sweep.discovery.runOne()).toBe("resting");
    sweep.advance(40_000);
    expect(await sweep.discovery.runOne()).toBe("inspected");
  });

  test("a clock that is set back ends the rest instead of stretching it", async () => {
    const sweep = pacedSweep({ visitMs: 10_000 });
    expect(await sweep.discovery.runOne()).toBe("inspected");
    sweep.advance(-60 * 60 * 1_000);
    expect(await sweep.discovery.runOne()).toBe("inspected");
  });

  test("a pending command still reports blocked while resting", async () => {
    let allowed = true;
    const sweep = pacedSweep({ visitMs: 10_000, canInspect: () => allowed });
    expect(await sweep.discovery.runOne()).toBe("inspected");
    allowed = false;
    expect(await sweep.discovery.runOne()).toBe("blocked");
  });

  test("visits a switch that lacks its toggle after cameras and before sensors", async () => {
    const inspected: string[] = [];
    const camera = cameraInventory().devices.at(-1)!;
    const sensor = tieredRefreshPriorityInventory().devices.find((device) => device.name === "거실창문센서")!;
    const plug = switchWithUnrelatedButtonInventory().devices[0]!;
    const discovery = new DeviceDetailDiscovery({
      inventory: () => ({ ...inventory(), devices: [sensor, plug, camera] }),
      inspector: { inspectDeviceDetails: async ({ deviceName }) => { inspected.push(deviceName); } },
      canInspect: () => true,
      maxAttempts: 1
    });

    for (let pass = 0; pass < 3; pass += 1) expect(await discovery.runOne()).toBe("inspected");
    expect(inspected).toEqual([camera.name, plug.name, sensor.name]);
  });

  test("pauses while runtime or the physical-action probe forbids extra pages", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => inventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => false
    });

    expect(await discovery.runOne()).toBe("blocked");
    expect(inspectDeviceDetails).not.toHaveBeenCalled();
  });

  test("bounds failed discovery attempts until the browser context is reset", async () => {
    const inspectDeviceDetails = vi.fn(async () => {
      throw new Error("not_found");
    });
    const discovery = new DeviceDetailDiscovery({
      inventory: () => undiscoveredOnlyInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 2
    });

    expect(await discovery.runOne()).toBe("failed");
    expect(await discovery.runOne()).toBe("failed");
    expect(await discovery.runOne()).toBe("idle");
    discovery.reset();
    expect(await discovery.runOne()).toBe("failed");
  });

  test("enforces max attempts for the per-session detail sweep", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => undiscoveredOnlyInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 1
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(await discovery.runOne()).toBe("idle");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(1);
  });

  test("exposes sanitized failure diagnostics for runtime logs", async () => {
    const discovery = new DeviceDetailDiscovery({
      inventory: () => inventory(),
      inspector: {
        inspectDeviceDetails: vi.fn(async () => {
          throw new Error("not_found");
        })
      },
      canInspect: () => true,
      maxAttempts: 1
    });

    expect(await discovery.runOne()).toBe("failed");

    expect(discovery.lastFailure()).toEqual({
      deviceId: "dev_001",
      reason: "not_found"
    });
  });

  test("redacts unsafe detail discovery failure messages", async () => {
    const discovery = new DeviceDetailDiscovery({
      inventory: () => inventory(),
      inspector: {
        inspectDeviceDetails: vi.fn(async () => {
          throw new Error("token=raw-secret");
        })
      },
      canInspect: () => true,
      maxAttempts: 1
    });

    expect(await discovery.runOne()).toBe("failed");

    expect(discovery.lastFailure()).toEqual({
      deviceId: "dev_001",
      reason: "detail_discovery_error"
    });
  });

  test("does not consume a discovery attempt when foreground control preempts it", async () => {
    const inspectDeviceDetails = vi.fn(async () => {
      throw new Error("detail_discovery_preempted");
    });
    const discovery = new DeviceDetailDiscovery({
      inventory: () => inventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      maxAttempts: 1
    });

    expect(await discovery.runOne()).toBe("blocked");
    expect(await discovery.runOne()).toBe("blocked");
    expect(inspectDeviceDetails).toHaveBeenCalledTimes(2);
  });

  test("requests a longer detail settle window for camera image devices", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const rawImageUrl =
      "https://mediaserv.media1203.ec2.st-av.net/image?source_id=raw-camera&image_id=raw-still";
    const discovery = new DeviceDetailDiscovery({
      inventory: () => cameraInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true,
      resolveCameraImageUrl: (deviceId) =>
        deviceId === "dev_camera" ? rawImageUrl : undefined
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "Home camera",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" },
      detailSettleMs: 5_000,
      cameraImageUrl: rawImageUrl
    });
  });

  test("does not treat stray image attributes on a window sensor as a camera", async () => {
    const inspectDeviceDetails = vi.fn(async () => undefined);
    const discovery = new DeviceDetailDiscovery({
      inventory: () => windowSensorInventory(),
      inspector: { inspectDeviceDetails },
      canInspect: () => true
    });

    expect(await discovery.runOne()).toBe("inspected");
    expect(inspectDeviceDetails).toHaveBeenCalledWith({
      deviceName: "거실창문센서",
      locationId: "loc_001",
      locationNames: { loc_001: "Home" }
    });
  });
});

function inventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [{ id: "identifier_room", locationId: "loc_001", name: "Living room" }],
    devices: [
      {
        id: "dev_001",
        locationId: "loc_001",
        roomId: "identifier_room",
        name: "Sensor",
        type: null,
        online: true,
        states: []
      },
      {
        id: "dev_002",
        locationId: "loc_001",
        roomId: null,
        name: "Known control",
        type: null,
        online: true,
        states: [],
        controls: [
          {
            id: "control",
            kind: "button",
            label: "Refresh",
            component: "main",
            capability: "refresh",
            attribute: "refresh"
          }
        ]
      }
    ],
    scenes: []
  };
}

function cameraInventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [],
    devices: [
      {
        id: "dev_camera",
        locationId: "loc_001",
        roomId: null,
        name: "Home camera",
        type: null,
        online: true,
        states: [
          {
            component: "main",
            capability: "videoCapture",
            attribute: "image",
            value:
              "https://mediaserv.media1203.ec2.st-av.net/image?source_id=camera&image_id=still",
            unit: null,
            updatedAt: null
          }
        ],
        controls: [
          {
            id: "sound",
            kind: "toggle",
            label: "Sound",
            component: "main",
            capability: "soundDetection",
            attribute: "sound"
          }
        ]
      }
    ],
    scenes: []
  };
}

function valueOnlyControlInventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [{ id: "identifier_living", locationId: "loc_001", name: "거실" }],
    devices: [
      {
        id: "dev_window",
        locationId: "loc_001",
        roomId: "identifier_living",
        name: "거실창문센서",
        type: "custom_window_h",
        online: true,
        presentation: { assetType: "custom_window_h" },
        states: [
          {
            component: "main",
            capability: "contactSensor",
            attribute: "contact",
            value: "closed",
            unit: null,
            updatedAt: "2026-08-25T02:11:34Z"
          },
          {
            component: "main",
            capability: "battery",
            attribute: "battery",
            value: 91,
            unit: "%",
            updatedAt: "2026-04-01T17:21:43Z"
          },
          {
            component: "legendabsolute60149",
            capability: "legendabsolute60149.signalMetrics",
            attribute: "signalMetrics",
            value: "KST-9: 2026/04/01 11:28 LQI: 184  RSSI: -95dbm",
            unit: null,
            updatedAt: "2026-04-01T11:28:55Z"
          }
        ],
        controls: [
          {
            id: "contact",
            kind: "value",
            label: "Contact sensor",
            component: "main",
            capability: "contactSensor",
            attribute: "contact"
          },
          {
            id: "battery",
            kind: "value",
            label: "Battery",
            component: "main",
            capability: "battery",
            attribute: "battery"
          },
          {
            id: "signalMetrics",
            kind: "value",
            label: "Received Signal Metrics",
            component: "legendabsolute60149",
            capability: "legendabsolute60149.signalMetrics",
            attribute: "signalMetrics"
          }
        ]
      }
    ],
    scenes: []
  };
}

function actionableControlInventory(): BridgeInventory {
  const inventory = valueOnlyControlInventory();
  return {
    ...inventory,
    devices: inventory.devices.map((device) => ({
      ...device,
      controls: [
        ...(device.controls ?? []),
        {
          id: "switch",
          kind: "toggle" as const,
          label: "Power",
          component: "main",
          capability: "switch",
          attribute: "switch",
          command: "on"
        }
      ]
    }))
  };
}

/** Many sensors, a visit that takes a fixed time, and the runtime's 15-second tick. */
function pacedSweep({ visitMs, canInspect = () => true }: { visitMs: number; canInspect?: () => boolean }) {
  let nowMs = 0;
  const visits: number[] = [];
  const base = undiscoveredOnlyInventory();
  const devices = Array.from({ length: 500 }, (_, index) => ({
    ...base.devices[0]!, id: `dev_${index}`, name: `Sensor ${index}`
  }));
  const discovery = new DeviceDetailDiscovery({
    inventory: () => ({ ...base, devices }),
    inspector: { inspectDeviceDetails: async () => { visits.push(nowMs); nowMs += visitMs; } },
    canInspect,
    restAfterVisitMs: detailDiscoveryRestMs,
    now: () => nowMs
  });
  return {
    discovery,
    advance: (ms: number) => { nowMs += ms; },
    runFor: async (totalMs: number) => {
      for (let tick = 0; tick < totalMs; tick += 15_000) {
        if (nowMs > tick) continue;
        nowMs = tick;
        await discovery.runOne();
      }
      return visits;
    }
  };
}

function memoryStore() {
  let records = new Map<string, { nameHash: string; exhaustedAtMs: number }>();
  return {
    load: () => new Map(records),
    save: (next: ReadonlyMap<string, { nameHash: string; exhaustedAtMs: number }>) => {
      records = new Map(next);
    }
  };
}

function completeCameraInventory(): BridgeInventory {
  const inventory = cameraInventory();
  return {
    ...inventory,
    devices: inventory.devices.map((device) => ({
      ...device,
      controls: [
        ...(device.controls ?? []),
        {
          id: "camera_power",
          kind: "toggle" as const,
          label: "Power",
          component: "main",
          capability: "switch",
          attribute: "switch",
          command: "on"
        }
      ]
    }))
  };
}

function undiscoveredOnlyInventory(): BridgeInventory {
  return {
    ...inventory(),
    devices: [inventory().devices[0]!]
  };
}

function refreshOnlyControlInventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [],
    devices: [
      {
        id: "dev_203",
        locationId: "loc_001",
        roomId: null,
        name: "Galaxy Home Mini",
        type: "speaker",
        online: true,
        states: Array.from({ length: 50 }, (_, index) => ({
          component: "main",
          capability: `capability_${index}`,
          attribute: `attribute_${index}`,
          value: index,
          unit: null,
          updatedAt: "2026-08-28T00:00:00Z"
        })),
        controls: [
          {
            id: "refresh",
            kind: "button",
            label: "Refresh",
            component: "main",
            capability: "refresh",
            attribute: "refresh",
            command: "refresh"
          }
        ]
      }
    ],
    scenes: []
  };
}

function switchWithUnrelatedButtonInventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [],
    devices: [
      {
        id: "dev_switch",
        locationId: "loc_001",
        roomId: null,
        name: "Living room switch",
        type: "switch",
        online: true,
        states: [
          {
            component: "main",
            capability: "switch",
            attribute: "switch",
            value: "off",
            unit: null,
            updatedAt: "2026-08-28T00:00:00Z"
          }
        ],
        controls: [
          {
            id: "refresh",
            kind: "button",
            label: "Refresh",
            component: "main",
            capability: "refresh",
            attribute: "refresh",
            command: "refresh"
          },
          {
            id: "identify",
            kind: "button",
            label: "Identify",
            component: "main",
            capability: "legendabsolute60149.identify",
            attribute: "identify",
            command: "identify"
          }
        ]
      }
    ],
    scenes: []
  };
}

function switchWithExactToggleInventory(): BridgeInventory {
  const inventory = switchWithUnrelatedButtonInventory();
  return {
    ...inventory,
    devices: inventory.devices.map((device) => ({
      ...device,
      controls: [
        ...(device.controls ?? []),
        {
          id: "toggle:main:switch:switch",
          kind: "toggle" as const,
          label: "Power",
          component: "main",
          capability: "switch",
          attribute: "switch",
          command: "on"
        }
      ]
    }))
  };
}

function mixedDiscoveryPriorityInventory(): BridgeInventory {
  const valueOnly = valueOnlyControlInventory();
  return {
    ...valueOnly,
    devices: [
      {
        id: "dev_generic",
        locationId: "loc_001",
        roomId: null,
        name: "Generic undiscovered",
        type: null,
        online: true,
        states: []
      },
      ...valueOnly.devices
    ]
  };
}

function tieredRefreshPriorityInventory(): BridgeInventory {
  const valueOnly = valueOnlyControlInventory();
  return {
    ...valueOnly,
    devices: [
      {
        id: "dev_contact_only",
        locationId: "loc_001",
        roomId: null,
        name: "Contact only",
        type: "contact_sensor",
        online: true,
        states: [
          {
            component: "main",
            capability: "contactSensor",
            attribute: "contact",
            value: "closed",
            unit: null,
            updatedAt: "2026-08-25T02:11:34Z"
          }
        ],
        controls: [
          {
            id: "contact",
            kind: "value",
            label: "Contact sensor",
            component: "main",
            capability: "contactSensor",
            attribute: "contact"
          }
        ]
      },
      {
        id: "dev_signal_only",
        locationId: "loc_001",
        roomId: null,
        name: "Signal only",
        type: "signal_sensor",
        online: true,
        states: [
          {
            component: "legendabsolute60149",
            capability: "legendabsolute60149.signalMetrics",
            attribute: "signalMetrics",
            value: "KST-9: 2026/04/01 11:28 LQI: 184  RSSI: -95dbm",
            unit: null,
            updatedAt: "2026-04-01T11:28:55Z"
          }
        ],
        controls: [
          {
            id: "signalMetrics",
            kind: "value",
            label: "Received Signal Metrics",
            component: "legendabsolute60149",
            capability: "legendabsolute60149.signalMetrics",
            attribute: "signalMetrics"
          }
        ]
      },
      ...valueOnly.devices
    ]
  };
}

function valueThenCameraInventory(): BridgeInventory {
  const valueOnly = valueOnlyControlInventory();
  const camera = cameraInventory();
  return {
    ...valueOnly,
    devices: [...camera.devices, ...valueOnly.devices]
  };
}

function windowSensorInventory(): BridgeInventory {
  return {
    schemaVersion: 1,
    sequence: 1,
    locations: [{ id: "loc_001", name: "Home" }],
    rooms: [],
    devices: [
      {
        id: "dev_window",
        locationId: "loc_001",
        roomId: null,
        name: "거실창문센서",
        type: "custom_window_h",
        online: true,
        presentation: { assetType: "custom_window_h" },
        states: [
          {
            component: "main",
            capability: "contactSensor",
            attribute: "contact",
            value: "closed",
            unit: null,
            updatedAt: "2026-08-25T02:11:34Z"
          },
          {
            component: "main",
            capability: "imageCapture",
            attribute: "imageTransferProgress",
            value: 100,
            unit: "%",
            updatedAt: "2026-04-01T11:28:55Z"
          }
        ]
      }
    ],
    scenes: []
  };
}
