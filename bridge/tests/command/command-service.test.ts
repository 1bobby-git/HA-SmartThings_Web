import { describe, expect, test, vi } from "vitest";

import {
  SafeCommandService,
  type ComponentTransactionExecutionInput,
  type CommandResyncEvidence,
  type DeviceActionExecutionInput,
  type SafeCommandExecutor
} from "../../src/command/command-service.js";
import type { SanitizedCaptureRecord } from "../../src/state/capture-store.js";
import { DeviceStore, type BridgeStateSource } from "../../src/state/device-store.js";
import { RuntimeStatusStore } from "../../src/state/runtime-state.js";

describe("SafeCommandService", () => {
  // Regression coverage for raw matching GETs rejected by a stale switch cache.
  describe("Exact switch status corroboration regression", () => {
    const switchTimestamp = "2026-09-15T04:39:00Z";
    const switchBody = (value: string, timestamp: string | null) => ({ items: [{
      deviceId: "dev_001", locationId: "loc_001", label: "Regression switch", type: "switch",
      status: { components: { main: { identifier_switch: { switch: { value, timestamp } } } } }
    }] });
    const switchRequest = (command = "off") => ({ targetType: "device", targetId: "dev_001",
      component: "main", capability: "identifier_switch", attribute: "switch", command,
      arguments: [], clientRequestId: "switch_status_regression_request" });

    test.each([null, switchTimestamp])("confirms same-value GETs with %s timestamps without retransmitting", async (timestamp) => {
      vi.useFakeTimers();
      const store = readyDeviceStore();
      try {
        const { readLightCommandStatus } = await import("../../src/command/light-status-recheck.js");
        store.observeAdvancedDeviceSnapshot(switchBody("on", switchTimestamp));
        const executeDeviceAction = vi.fn(async () => ({ state: "ACCEPTED" as const,
          transport: "advanced" as const, acceptedAtMs: Date.now(), sentAtMs: Date.now() }));
        const read = vi.fn(async () => switchBody("off", timestamp));
        const onDeviceDiagnostic = vi.fn();
        const beginDeviceCommand = vi.spyOn(store, "beginDeviceCommand");
        const resync = vi.fn(async (request?: import("../../src/command/command-service.js").CommandResyncRequest) => {
          const startedAtMs = Date.now();
          const observedStates = await readLightCommandStatus(store, "dev_001", "loc_001",
            read, request?.lightComponent, request?.switchTarget);
          return { source: "advanced_device_status" as const, deviceId: "dev_001", locationId: "loc_001",
            authoritativeSnapshot: false, startedAtMs, observedStates };
        });
        const service = new SafeCommandService({ devices: store, status: connectedStatus(),
          executor: { executeDeviceAction }, timeoutMs: 300, resyncAfterMs: 1, resync, onDeviceDiagnostic });
        const pending = service.execute(switchRequest()).then(value => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error }));
        await vi.advanceTimersByTimeAsync(400);
        const outcome = await pending;
        expect(outcome.error).toBeUndefined();
        expect(outcome.value).toMatchObject({ status: "confirmed", lifecycle: "CONFIRMED_BY_STATUS" });
        expect(executeDeviceAction).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledTimes(2);
        expect(beginDeviceCommand).toHaveBeenCalledOnce();
        expect(resync).toHaveBeenCalledWith({ deviceId: "dev_001", switchTarget: { component: "main", capability: "identifier_switch" } });
        expect(store.commandState("dev_001", "loc_001", "main", "identifier_switch", "switch"))
          .toMatchObject({ value: "off", updatedAt: switchTimestamp, commandReadVerified: true });
        expect(onDeviceDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ stage: "read", matches: true, cacheMatches: true }));
      } finally {
        await store.close();
        vi.useRealTimers();
      }
    });

    test.each([null, switchTimestamp])("raw matches with %s alone remain insufficient without a switch proof", async (timestamp) => {
      vi.useFakeTimers();
      const store = readyDeviceStore();
      try {
        const { readLightCommandStatus } = await import("../../src/command/light-status-recheck.js");
        store.observeAdvancedDeviceSnapshot(switchBody("on", switchTimestamp));
        const executeDeviceAction = vi.fn(async () => ({ state: "ACCEPTED" as const,
          transport: "advanced" as const, acceptedAtMs: Date.now(), sentAtMs: Date.now() }));
        const onDeviceDiagnostic = vi.fn();
        const service = new SafeCommandService({ devices: store, status: connectedStatus(),
          executor: { executeDeviceAction }, timeoutMs: 300, resyncAfterMs: 1, onDeviceDiagnostic,
          resync: async () => {
            const startedAtMs = Date.now();
            // Deliberately retain the old generic route to reproduce the original failure.
            const observedStates = await readLightCommandStatus(store, "dev_001", "loc_001",
              async () => switchBody("off", timestamp));
            return { source: "advanced_device_status", deviceId: "dev_001", locationId: "loc_001",
              authoritativeSnapshot: false, startedAtMs, observedStates };
          }
        });
        const pending = service.execute(switchRequest()).then(value => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error }));
        await vi.advanceTimersByTimeAsync(400);
        const outcome = await pending;
        expect(outcome.error).toMatchObject({ code: "command_confirmation_timeout" });
        expect(executeDeviceAction).toHaveBeenCalledOnce();
        expect(onDeviceDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ stage: "read", matches: true, cacheMatches: false }));
      } finally {
        await store.close();
        vi.useRealTimers();
      }
    });

    test("returns accepted-unconfirmed immediately for a stale matching switch read", async () => {
      vi.useFakeTimers();
      const store = readyDeviceStore();
      try {
        store.observeAdvancedDeviceSnapshot(switchBody("on", "2026-09-18T23:38:40.036Z"));
        const executeDeviceAction = vi.fn(async () => ({
          state: "ACCEPTED" as const,
          transport: "advanced" as const,
          acceptedAtMs: Date.now(),
          sentAtMs: Date.now()
        }));
        let deviceReads = 0;
        const resync = vi.fn(async (
          request?: import("../../src/command/command-service.js").CommandResyncRequest
        ): Promise<CommandResyncEvidence> => {
          const startedAtMs = Date.now();
          if (!request?.deviceId) {
            return {
              source: "advanced_inventory",
              authoritativeSnapshot: true,
              startedAtMs
            };
          }
          deviceReads += 1;
          const observedStates = store.observeCommandDeviceStatus(
            switchBody(
              "off",
              deviceReads === 1
                ? "2026-09-18T22:43:37.762Z"
                : "2026-09-19T00:23:02.315Z"
            ),
            "dev_001",
            "loc_001"
          );
          return {
            source: "advanced_device_status",
            deviceId: request.deviceId,
            locationId: "loc_001",
            authoritativeSnapshot: false,
            startedAtMs,
            observedStates
          };
        });
        const service = new SafeCommandService({
          devices: store,
          status: connectedStatus(),
          executor: { executeDeviceAction },
          timeoutMs: 30_000,
          resyncAfterMs: 250,
          resync
        });
        const pending = service.execute({
          ...switchRequest(),
          clientRequestId: "switch_latency_regression_request"
        });

        await vi.advanceTimersByTimeAsync(249);
        expect(resync).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(resync).toHaveBeenCalledWith({
          deviceId: "dev_001",
          switchTarget: { component: "main", capability: "identifier_switch" }
        });

        await expect(pending).resolves.toMatchObject({
          status: "accepted_unconfirmed",
          confirmation: "accepted_receipt",
          lifecycle: "ACCEPTED_UNCONFIRMED",
          transport: "advanced"
        });
        expect(executeDeviceAction).toHaveBeenCalledOnce();
        expect(resync.mock.calls.some(([request]) => request === undefined)).toBe(false);

        await vi.advanceTimersByTimeAsync(149);
        expect(resync).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(resync).toHaveBeenCalledTimes(2);
        expect(resync).toHaveBeenLastCalledWith({
          deviceId: "dev_001",
          switchTarget: { component: "main", capability: "identifier_switch" }
        });
        expect(store.commandState(
          "dev_001", "loc_001", "main", "identifier_switch", "switch"
        )).toMatchObject({ value: "off", updatedAt: "2026-09-19T00:23:02.315Z" });

        await vi.advanceTimersByTimeAsync(2_000);
        expect(resync).toHaveBeenCalledTimes(2);
      } finally {
        await store.close();
        vi.useRealTimers();
      }
    });
  });

  test.each([
    ["setUpdown", { type: "string", enum: ["minus_2", "minus_1", "plus_1", "plus_2"] }, ["plus_1"], "state"],
    ["setFreeze", { type: "string", enum: ["on", "off"] }, ["on"], "state"],
    ["setPeopleCounter", { type: "integer", minimum: 0, maximum: 65535 }, [0], "state"],
    ["setPeopleCounter", { type: "integer", minimum: 0, maximum: 65535 }, [65535], "state"],
    ["refresh", undefined, [], "accepted_receipt"],
    ["push", undefined, [], "accepted_receipt"]
  ] as Array<[
    string,
    import("../../src/advanced/types.js").AdvancedCapabilitySchema | undefined,
    import("../../src/state/device-store.js").BridgeJsonValue[],
    "state" | "accepted_receipt"
  ]>)("dispatches catalog %s without inventing a switch state", async (command, schema, args, confirmation) => {
    const store = readyDeviceStore();
    const component = "identifier_c9246e0ac435";
    const capability = "identifier_catalog_counter";
    observeAdvancedCatalog(store, [advancedCommand(capability, String(command), {
      component, confirmation,
      arguments: schema ? [{ name: "value", required: true, sensitive: false, schema }] : []
    })]);
    const before = store.snapshot();
    const executeDeviceAction = vi.fn(async () => ({
      state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now()
    }));
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({ devices: store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 20, resync });
    const request = { targetType: "device", targetId: "dev_001", component, capability,
      command, arguments: args, clientRequestId: "request_catalog_input", requireAdvanced: true,
      ...(confirmation === "state" ? { confirm: false } : {}) };
    const result = await service.execute(request);
    expect(result).toMatchObject({ status: "accepted_unconfirmed", confirmation: "accepted_receipt",
      lifecycle: "ACCEPTED_UNCONFIRMED", transport: "advanced" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: "dev_001", component, capability, command, arguments: args, requireAdvanced: true
    }));
    expect(resync).not.toHaveBeenCalled();
    expect(store.snapshot().devices).toEqual(before.devices);
    store.close();
  });

  test.each([-1, 65536, 1.5, true, "3"])("rejects invalid catalog integer %s before dispatch", async (value) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_counter", "setPeopleCounter", {
      confirmation: "state", arguments: [{ name: "value", required: true, sensitive: false,
        schema: { type: "integer", minimum: 0, maximum: 65535 } }]
    })]);
    const executeDeviceAction = vi.fn(async () => undefined);
    const service = new SafeCommandService({ devices: store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 20, resync: vi.fn(async () => undefined) });
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_counter", command: "setPeopleCounter", arguments: [value],
      clientRequestId: "request_invalid_counter", requireAdvanced: true, confirm: false
    })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test("does not silently weaken a custom state-confirmation request", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_counter", "setPeopleCounter", {
      confirmation: "state", arguments: [{ name: "value", required: true, sensitive: false,
        schema: { type: "integer", minimum: 0, maximum: 65535 } }]
    })]);
    const executeDeviceAction = vi.fn(async () => undefined);
    const service = new SafeCommandService({ devices: store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 20, resync: vi.fn(async () => undefined) });
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_counter", command: "setPeopleCounter", arguments: [3],
      clientRequestId: "request_confirm_counter", requireAdvanced: true, confirm: true
    })).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test.each(["main", "switch2", "switch3", "switch4"])("a concrete %s switch control never becomes a component aggregate", async (component) => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    const controlId = component === "main" ? "identifier_toggle_aggregate" : `identifier_toggle_${component}`;
    const label = component === "main" ? "Aggregate power" : component;
    if (component !== "main") observeDeviceDetails(fixture.store, [
      detailSwatch("TOGGLE", "toggle", { swatchId: controlId, label,
        componentId: `identifier_${component}`, commands: ["on", "off"] })
    ]);
    fixture.executeDeviceAction.mockImplementation(async (input) => {
      fixture.store.observe(received(deviceEventFrame("off", "2026-09-01T02:00:00.000Z", "switch",
        "dev_001", "identifier_switch", undefined, input.component)));
      return undefined;
    });
    const result = await fixture.service.execute({
      targetType: "device", targetId: "dev_001", component: `identifier_${component}`,
      capability: "identifier_switch", attribute: "switch", controlId, controlLabel: label,
      command: "off", arguments: [], clientRequestId: `request_concrete_${component}`
    });
    expect(result.status).toBe("confirmed");
    expect(fixture.executeDeviceAction).toHaveBeenCalledOnce();
    expect(fixture.executeDeviceAction.mock.calls[0]?.[0]).toMatchObject({ deviceId: "dev_001", component: `identifier_${component}`, command: "off" });
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    const states = fixture.store.snapshot().devices.find((device) => device.id === "dev_001")!.states;
    for (const state of states.filter((item) => item.attribute === "switch" && item.componentRole)) {
      expect(state.value).toBe(state.component === `identifier_${component}` ? "off" : "on");
    }
    fixture.store.close();
  });

  test("unknown concrete control ID still fails without executing any aggregate", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    await expect(fixture.service.execute({
      targetType: "device", targetId: "dev_001", component: "identifier_main",
      capability: "identifier_switch", attribute: "switch", controlId: "identifier_missing",
      command: "off", arguments: [], clientRequestId: "request_missing_concrete"
    })).rejects.toMatchObject({ code: "capability_not_found" });
    expect(fixture.executeDeviceAction).not.toHaveBeenCalled();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    fixture.store.close();
  });

  test("a concrete main command does not require a guessed child mapping", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    configureChildMappedSwitch(fixture.store, { ambiguous: true });
    // The child fixture starts at 02:01; the default 01:00 event is stale.
    // Supply fresh evidence for only the explicitly requested parent channel.
    fixture.executeDeviceAction.mockImplementation(async (input) => {
      fixture.store.observe(received(deviceEventFrame("off", "2026-09-01T03:00:00.000Z", "switch",
        "dev_001", "identifier_switch", undefined, input.component)));
      return undefined;
    });
    const result = await fixture.service.execute({
      targetType: "device", targetId: "dev_001", component: "identifier_main",
      capability: "identifier_switch", attribute: "switch", controlId: "identifier_toggle_aggregate",
      controlLabel: "Aggregate power", command: "off", arguments: [], clientRequestId: "request_concrete_no_children"
    });
    expect(result.status).toBe("confirmed");
    expect(fixture.executeDeviceAction).toHaveBeenCalledOnce();
    expect(fixture.executeDeviceAction.mock.calls[0]?.[0].deviceId).toBe("dev_001");
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    fixture.store.close();
  });

  test.each(["door lock", "valve", "garage door"])("a concrete control retains the multi-component %s device guard", async (deviceType) => {
    const fixture = multiSwitchFixture(["main", "switch2"], { deviceType });
    await expect(fixture.service.execute({
      targetType: "device", targetId: "dev_001", component: "identifier_main",
      capability: "identifier_switch", attribute: "switch", controlId: "identifier_toggle_aggregate",
      command: "off", arguments: [], clientRequestId: `request_concrete_blocked_${deviceType.replaceAll(" ", "_")}`
    })).rejects.toMatchObject({ code: "unsupported_command" });
    expect(fixture.executeDeviceAction).not.toHaveBeenCalled();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    fixture.store.close();
  });

  test("uses a component transaction for a multi-switch aggregate", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    fixture.resync.mockImplementationOnce(async () => {
      fixture.setSwitchStates("off");
      return deviceStatusEvidence();
    });

    const result = await fixture.service.execute(aggregateCommand("off", "request_multi_switch_off"));

    expect(fixture.executeDeviceAction).not.toHaveBeenCalled();
    expect(fixture.executeComponentTransaction).toHaveBeenCalledOnce();
    expect(fixture.executeComponentTransaction.mock.calls[0]?.[0].actions.map(
      (action) => action.component
    )).toEqual([
      "identifier_main",
      "identifier_switch2",
      "identifier_switch3",
      "identifier_switch4"
    ]);
    expect(fixture.executeComponentTransaction.mock.calls[0]?.[0].rollbackActions.every(
      (action) => action.command === "on"
    )).toBe(true);
    expect(result).toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot",
      transport: "advanced",
      lifecycle: "CONFIRMED_BY_STATUS"
    });
  });

  test("keeps consecutive composite commands on their matched child devices", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    const mapped = configureChildMappedSwitch(fixture.store);
    let resyncState: "on" | "off" = "off";
    fixture.executeDeviceAction.mockResolvedValue({
      state: "ACCEPTED",
      transport: "location_native",
      acceptedAtMs: Date.now()
    });
    fixture.resync.mockImplementation(async (request) => {
      if (request?.deviceId === "dev_001") mapped.setParentStates(resyncState);
      else if (request?.deviceId) mapped.setChildState(request.deviceId, resyncState);
      return deviceStatusEvidence();
    });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_child_mapped_off"))
    ).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot",
      transport: "location_native"
    });

    expect(fixture.executeDeviceAction.mock.calls.map(([action]) => action.deviceId)).toEqual([
      "dev_145",
      "dev_116",
      "dev_117"
    ]);
    expect(fixture.executeDeviceAction.mock.calls.every(([action]) => action.component === "identifier_main")).toBe(
      true
    );
    expect(fixture.executeDeviceAction.mock.calls.every(([action]) => action.command === "off")).toBe(true);
    expect(
      fixture.executeDeviceAction.mock.calls.every(
        ([action]) => action.requireLocationNative === true
      )
    ).toBe(true);
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    expect(
      fixture.resync.mock.calls.map(([request]) => request?.deviceId).sort()
    ).toEqual(["dev_001", "dev_116", "dev_117", "dev_145"]);

    resyncState = "on";
    fixture.executeDeviceAction.mockClear();
    fixture.executeComponentTransaction.mockClear();
    fixture.resync.mockClear();
    await expect(
      fixture.service.execute(aggregateCommand("on", "request_child_route_again"))
    ).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot",
      transport: "location_native"
    });
    expect(fixture.executeDeviceAction.mock.calls.map(([action]) => action.deviceId)).toEqual([
      "dev_145",
      "dev_116",
      "dev_117"
    ]);
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
  });

  test("rolls back completed child Web commands after partial failure", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    configureChildMappedSwitch(fixture.store);
    fixture.executeDeviceAction.mockImplementation(async (action) => {
      if (action.deviceId === "dev_116" && action.command === "off") {
        throw new Error("child web failure");
      }
      return {
        state: "ACCEPTED" as const,
        transport: "location_native" as const,
        acceptedAtMs: Date.now()
      };
    });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_child_web_rollback"))
    ).rejects.toMatchObject({ code: "component_command_partial_failure" });
    expect(
      fixture.executeDeviceAction.mock.calls.map(([action]) => [
        action.deviceId,
        action.command
      ])
    ).toEqual([
      ["dev_145", "off"],
      ["dev_116", "off"],
      ["dev_145", "on"]
    ]);
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    expect(fixture.resync).not.toHaveBeenCalled();
  });

  test.each([
    ["ambiguous mapping", { ambiguous: true }],
    ["multiple scored mappings", { scoredAmbiguous: true }],
    ["offline child", { offlineChildId: "dev_116" }],
    ["dangerous child", { dangerousChildId: "dev_116" }],
    ["missing child capability version", { missingVersionChildId: "dev_116" }],
    ["invalid parent timestamp", { invalidParentTimestamp: true }],
    ["invalid child timestamp", { invalidChildTimestampId: "dev_116" }]
  ])("fails closed without parent fallback for %s", async (_name, options) => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    configureChildMappedSwitch(fixture.store, options);

    await expect(
      fixture.service.execute(aggregateCommand("off", `request_${_name.replaceAll(" ", "_")}`))
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(fixture.executeDeviceAction).not.toHaveBeenCalled();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
    expect(fixture.resync).not.toHaveBeenCalled();
  });

  test("waits for a final Advanced status refresh before rollback", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    fixture.resync
      .mockImplementationOnce(async () => ({
        source: "advanced_device_status",
        authoritativeSnapshot: false,
        startedAtMs: Date.now()
      }))
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates("off");
        return deviceStatusEvidence();
      });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_delayed_status"))
    ).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot",
      transport: "advanced"
    });
    expect(fixture.resync).toHaveBeenCalledTimes(2);
    expect(fixture.executeComponentTransaction).toHaveBeenCalledOnce();
  });

  test("requires device-status source evidence for component confirmation", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    fixture.resync
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates("off");
        return inventoryEvidence();
      })
      .mockImplementationOnce(async () => deviceStatusEvidence());

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_status_source"))
    ).resolves.toMatchObject({ status: "confirmed", transport: "advanced" });
    expect(fixture.resync).toHaveBeenCalledTimes(2);
  });

  test("does not confirm a matching event vector when Advanced status reads fail", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    fixture.executeComponentTransaction.mockImplementationOnce(async (input) => {
      fixture.setSwitchStates("off", "LOCATION_EVENT");
      return advancedReceipts(input.actions.length);
    });
    fixture.resync
      .mockRejectedValueOnce(new Error("private status failure"))
      .mockRejectedValueOnce(new Error("private status failure"))
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates("on");
        return deviceStatusEvidence();
      });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_event_without_status"))
    ).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(fixture.executeComponentTransaction).toHaveBeenCalledTimes(2);
  });

  test("bounds a hanging early Advanced status refresh", async () => {
    vi.useFakeTimers();
    try {
      const fixture = multiSwitchFixture(["main", "switch2"]);
      fixture.resync.mockImplementationOnce(
        async () => await new Promise<CommandResyncEvidence>(() => undefined)
      );

      const result = fixture.service.execute(
        aggregateCommand("off", "request_hanging_component_status")
      );
      const rejection = expect(result).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
      await vi.advanceTimersByTimeAsync(21);

      await rejection;
      expect(fixture.executeComponentTransaction).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("rolls back when Advanced status does not confirm every component", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    fixture.resync
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates({ main: "off", switch2: "off", switch3: "off", switch4: "on" });
        return deviceStatusEvidence();
      })
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates("on");
        return deviceStatusEvidence();
      });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_multi_rollback"))
    ).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(fixture.executeComponentTransaction).toHaveBeenCalledTimes(2);
    expect(fixture.executeComponentTransaction.mock.calls[1]?.[0].actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ component: "identifier_main", command: "on" }),
        expect.objectContaining({ component: "identifier_switch4", command: "on" })
      ])
    );
    expect(fixture.executeComponentTransaction.mock.calls[1]?.[0].rollbackActions.every(
      (action) => action.command === "on"
    )).toBe(true);
  });

  test("reports an explicit failure when the original component vector is not restored", async () => {
    const fixture = multiSwitchFixture(["main", "switch2", "switch3", "switch4"]);
    fixture.resync
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates({ main: "off", switch2: "off", switch3: "off", switch4: "on" });
        return deviceStatusEvidence();
      })
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates({ main: "on", switch2: "on", switch3: "off", switch4: "on" });
        return deviceStatusEvidence();
      });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_rollback_failed"))
    ).rejects.toMatchObject({ code: "component_command_rollback_failed" });
  });

  test("rolls back when the first Advanced status refresh fails", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    fixture.resync
      .mockRejectedValueOnce(new Error("private Advanced status detail"))
      .mockImplementationOnce(async () => {
        fixture.setSwitchStates("on");
        return deviceStatusEvidence();
      });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_status_failure"))
    ).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(fixture.executeComponentTransaction).toHaveBeenCalledTimes(2);
  });

  test("preserves a fixed component partial-failure code from the executor", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"]);
    fixture.executeComponentTransaction.mockRejectedValueOnce(
      new Error("component_command_partial_failure")
    );

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_component_partial"))
    ).rejects.toMatchObject({ code: "component_command_partial_failure" });
    expect(fixture.resync).not.toHaveBeenCalled();
  });

  test("keeps single-component devices on the verified Web path", async () => {
    const fixture = multiSwitchFixture(["main"]);

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_single_switch"))
    ).resolves.toMatchObject({ status: "confirmed", confirmation: "device_event" });
    expect(fixture.executeDeviceAction).toHaveBeenCalledOnce();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
  });

  test("keeps the verified Web path when any component capability version is missing", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"], { includeVersions: false });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_missing_version"))
    ).resolves.toMatchObject({ status: "confirmed", confirmation: "device_event" });
    expect(fixture.executeDeviceAction).toHaveBeenCalledOnce();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
  });

  test("rejects dangerous multi-component device types", async () => {
    const fixture = multiSwitchFixture(["main", "switch2"], { deviceType: "door lock" });

    await expect(
      fixture.service.execute(aggregateCommand("off", "request_dangerous_multi"))
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(fixture.executeDeviceAction).not.toHaveBeenCalled();
    expect(fixture.executeComponentTransaction).not.toHaveBeenCalled();
  });

  test("returns the transport receipt for an explicitly unconfirmed stateful command", async () => {
    const store = readyDeviceStore();
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => ({
          state: "ACCEPTED" as const,
          transport: "advanced" as const,
          acceptedAtMs: Date.now()
        }))
      },
      timeoutMs: 1_000,
      resync
    });

    await expect(
      service.execute({
        ...command("on", "request_no_confirm"),
        confirm: false,
        timeout: 25
      })
    ).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt",
      transport: "advanced"
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test("confirms switch commands only after a newer matching push event", async () => {
    const store = readyDeviceStore();
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => {
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    const result = await service.execute(command("on", "request_001"));

    expect(result).toMatchObject({
      schemaVersion: 1,
      status: "confirmed",
      confirmation: "device_event",
      transport: "smartthings_web_ui"
    });
    expect(result.sequence).toBeGreaterThan(2);
    expect(executor.executeDeviceAction).toHaveBeenCalledWith({
      action: "on",
      arguments: [],
      attribute: "switch",
      capability: "identifier_switch",
      command: "on",
      component: "main",
      controlId: "identifier_toggle_power",
      controlLabel: "Power",
      deviceId: "dev_001",
      deviceName: "Safe plug",
      locationId: "loc_001",
      locationNames: {},
      nativeCommand: "on"
    });
  });

  test("rejects a matching state event when both command IDs exist and differ", async () => {
    const store = readyDeviceStore();
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(
            received(
              deviceEventFrame(
                "on",
                "2026-08-25T00:00:01Z",
                "switch",
                "dev_001",
                "identifier_switch",
                "other-command"
              )
            )
          );
          return {
            state: "ACCEPTED" as const,
            transport: "advanced" as const,
            acceptedAtMs: Date.now(),
            commandId: "expected-command"
          };
        })
      },
      timeoutMs: 10,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_command_id"))).rejects.toMatchObject({
      code: "command_confirmation_timeout"
    });
  });

  test("rejects a matching event that occurred before the Advanced command was sent", async () => {
    const store = readyDeviceStore();
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(
            received(
              deviceEventFrame("on", "2026-08-25T00:00:01Z")
            )
          );
          return {
            state: "ACCEPTED" as const,
            transport: "advanced" as const,
            sentAtMs: Date.parse("2026-08-25T00:00:02Z"),
            acceptedAtMs: Date.parse("2026-08-25T00:00:03Z")
          };
        })
      },
      timeoutMs: 10,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_pre_send_event"))).rejects.toMatchObject({
      code: "command_confirmation_timeout"
    });
  });

  test("confirms numeric state with bounded device rounding tolerance", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_level_tolerance",
        attributeName: "level",
        capabilityId: "identifier_switchLevel",
        min: 0,
        max: 100,
      }),
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(
            received(
              deviceEventFrame(
                70.00005,
                "2026-08-25T00:00:01Z",
                "level",
                "dev_001",
                "identifier_switchLevel"
              )
            )
          );
        }),
      },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined),
    });

    await expect(
      service.execute(
        deviceCommand("setNumber", "request_numeric_tolerance", {
          attribute: "level",
          arguments: [70],
          capability: "identifier_switchLevel",
          controlId: "identifier_level_tolerance",
        })
      )
    ).resolves.toMatchObject({ status: "confirmed" });
  });

  test("dispatches a descriptor-backed accepted-receipt TTS command through Advanced only", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "phrase",
            required: true,
            sensitive: false,
            schema: { type: "string" }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => ({
        state: "ACCEPTED" as const,
        transport: "advanced" as const,
        acceptedAtMs: Date.now()
      }))
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: ["hello from catalog"],
        requireAdvanced: true,
        clientRequestId: "request_tts_catalog"
      })
    ).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt",
      lifecycle: "ACCEPTED_UNCONFIRMED",
      transport: "advanced"
    });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(
      expect.objectContaining({
        requireAdvanced: true,
        capabilityVersion: 1,
        command: "speak",
        arguments: ["hello from catalog"]
      })
    );
  });

  test("bounds the Advanced POST of a receipt-only TTS command by the caller timeout", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        confirmation: "accepted_receipt",
        arguments: [
          { name: "phrase", required: true, sensitive: false, schema: { type: "string" } }
        ]
      })
    ]);
    const executeDeviceAction = vi.fn(async (_input: DeviceActionExecutionInput) => ({
      state: "ACCEPTED" as const,
      transport: "advanced" as const,
      acceptedAtMs: Date.now()
    }));
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });
    const request = {
      targetType: "device",
      targetId: "dev_001",
      component: "main",
      capability: "identifier_speechSynthesis",
      command: "speak",
      arguments: ["hello"],
      requireAdvanced: true
    };

    await service.execute({ ...request, timeout: 30, clientRequestId: "request_tts_timeout_30" });
    await service.execute({ ...request, timeout: 120, clientRequestId: "request_tts_timeout_120" });
    await service.execute({ ...request, clientRequestId: "request_tts_timeout_default" });

    expect(executeDeviceAction.mock.calls[0]![0]).toMatchObject({ timeoutMs: 30_000 });
    // The authenticated page request accepts at most 60 seconds.
    expect(executeDeviceAction.mock.calls[1]![0]).toMatchObject({ timeoutMs: 60_000 });
    expect(executeDeviceAction.mock.calls[2]![0]).not.toHaveProperty("timeoutMs");
  });

  test("enforces descriptor string maxLength for Advanced TTS arguments", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "phrase",
            required: true,
            sensitive: false,
            schema: { type: "string", maxLength: 1000 }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => ({
        state: "ACCEPTED" as const,
        transport: "advanced" as const,
        acceptedAtMs: Date.now()
      }))
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: ["x".repeat(1000)],
        requireAdvanced: true,
        clientRequestId: "request_tts_catalog_1000"
      })
    ).resolves.toMatchObject({ status: "accepted_unconfirmed" });
    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: ["x".repeat(1001)],
        requireAdvanced: true,
        clientRequestId: "request_tts_catalog_1001"
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executor.executeDeviceAction).toHaveBeenCalledTimes(1);
  });

  test("rejects token-safe arbitrary commands without an exact persisted descriptor", async () => {
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: readyDeviceStore(),
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_switch",
        attribute: "detectionFrequency",
        command: "setDetectionFrequency",
        arguments: [42],
        clientRequestId: "request_dynamic_schema_closed"
      })
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test.each([
    ["missing required phrase", [], "invalid_arguments"],
    ["wrong phrase type", [42], "invalid_arguments"],
    ["control characters", ["bad\nphrase"], "invalid_arguments"],
    ["oversize phrase", ["x".repeat(2049)], "invalid_arguments"]
  ] as const)("rejects descriptor TTS arguments with %s", async (_name, args, code) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "phrase",
            required: true,
            sensitive: false,
            schema: { type: "string" }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: args,
        clientRequestId: `request_tts_${_name.replaceAll(" ", "_")}`
      })
    ).rejects.toMatchObject({ code });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("rejects a missing positional required descriptor argument after an optional argument", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "mode",
            required: false,
            sensitive: false,
            schema: { type: "string" }
          },
          {
            name: "phrase",
            required: true,
            sensitive: false,
            schema: { type: "string" }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: ["auto"],
        clientRequestId: "request_positional_required"
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test.each([
    ["boolean", { type: "boolean" }, [true]],
    ["array", { type: "array" }, [["eco", "sleep"]]],
    ["object", { type: "object" }, [{ mode: "eco" }]]
  ] as const)("accepts descriptor %s arguments", async (_name, schema, args) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_customCapability", "setCustomValue", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "value",
            required: true,
            sensitive: false,
            schema
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => ({
        state: "ACCEPTED" as const,
        transport: "advanced" as const,
        acceptedAtMs: Date.now()
      }))
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_customCapability",
        command: "setCustomValue",
        arguments: args,
        clientRequestId: `request_descriptor_accepts_${_name}`
      })
    ).resolves.toMatchObject({ status: "accepted_unconfirmed", transport: "advanced" });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(
      expect.objectContaining({ requireAdvanced: true, arguments: args })
    );
  });

  test.each([
    ["boolean rejects string", { type: "boolean" }, ["true"]],
    ["array rejects object", { type: "array" }, [{ value: "eco" }]],
    ["object rejects array", { type: "object" }, [["eco"]]],
    ["extra argument", { type: "boolean" }, [true, false]]
  ] as const)("rejects descriptor %s", async (_name, schema, args) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_customCapability", "setCustomValue", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "value",
            required: true,
            sensitive: false,
            schema
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_customCapability",
        command: "setCustomValue",
        arguments: args,
        clientRequestId: `request_descriptor_rejects_${_name.replaceAll(" ", "_")}`
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("rejects cyclic descriptor arguments before dispatch", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_customCapability", "setCustomValue", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "value",
            required: true,
            sensitive: false,
            schema: { type: "object" }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_customCapability",
        command: "setCustomValue",
        arguments: [cyclic],
        clientRequestId: "request_descriptor_cyclic"
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("rejects descriptor argument payloads over the JSON byte bound before dispatch", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_customCapability", "setCustomValue", {
        confirmation: "accepted_receipt",
        arguments: [
          {
            name: "value",
            required: true,
            sensitive: false,
            schema: { type: "array" }
          }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_customCapability",
        command: "setCustomValue",
        arguments: [[("x").repeat(16_385)]],
        clientRequestId: "request_descriptor_oversize_payload"
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test.each([
    ["enum mismatch", "setMode", ["away"], { type: "string", enum: ["eco", "auto"] }],
    ["number below minimum", "setLevel", [-1], { type: "number", minimum: 0, maximum: 100 }],
    ["integer above maximum", "setLevel", [101], { type: "integer", minimum: 0, maximum: 100 }]
  ])("rejects descriptor arguments with %s", async (_name, commandName, args, schema) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_switchLevel", commandName, {
        arguments: [
          {
            name: "value",
            required: true,
            sensitive: false,
            schema: schema as Parameters<DeviceStore["observeAdvancedCommandCatalog"]>[1][number]["arguments"][number]["schema"]
          }
        ]
      })
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_switchLevel",
        attribute: "level",
        command: commandName,
        arguments: args,
        clientRequestId: `request_descriptor_${_name.replaceAll(" ", "_")}`
      })
    ).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  test("rejects ambiguous descriptor matches before dispatch", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_speechSynthesis", "speak", {
        label: "Speak phrase",
        confirmation: "accepted_receipt",
        arguments: [
          { name: "phrase", required: true, sensitive: false, schema: { type: "string" } }
        ]
      }),
      advancedCommand("identifier_speechSynthesis", "speak", {
        label: "Speak mode",
        confirmation: "accepted_receipt",
        arguments: [
          { name: "mode", required: true, sensitive: false, schema: { type: "string" } }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = { executeDeviceAction: vi.fn(async () => undefined) };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_speechSynthesis",
        command: "speak",
        arguments: ["hello"],
        clientRequestId: "request_ambiguous_advanced"
      })
    ).rejects.toMatchObject({ code: "command_control_ambiguous" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("rejects a state descriptor when no existing state can verify the desired value", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_audioNotification", "playTrackAndRestore")
    ]);
    const executor: SafeCommandExecutor = { executeDeviceAction: vi.fn(async () => undefined) };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_audioNotification",
        command: "playTrackAndRestore",
        arguments: [],
        clientRequestId: "request_state_without_state"
      })
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("sends an audioNotification playTrackAndRestore URI receipt-only when confirm is false", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_audioNotification", "playTrackAndRestore", {
        capabilityRole: "audionotification",
        arguments: [
          { name: "uri", required: true, sensitive: false, schema: { type: "string" } },
          { name: "level", required: false, sensitive: false, schema: { type: "integer", minimum: 0, maximum: 100 } }
        ]
      })
    ]);
    const executeDeviceAction = vi.fn(async () => ({
      state: "ACCEPTED" as const,
      transport: "advanced" as const,
      acceptedAtMs: Date.now()
    }));
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        targetType: "device",
        targetId: "dev_001",
        component: "main",
        capability: "identifier_audioNotification",
        command: "playTrackAndRestore",
        arguments: ["http://ha.local:8123/api/tts_proxy/a.mp3"],
        requireAdvanced: true,
        confirm: false,
        timeout: 30,
        clientRequestId: "request_tts_receipt"
      })
    ).resolves.toMatchObject({ status: "accepted_unconfirmed", confirmation: "accepted_receipt" });
    expect(executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      command: "playTrackAndRestore",
      capability: "identifier_audioNotification",
      arguments: ["http://ha.local:8123/api/tts_proxy/a.mp3"],
      requireAdvanced: true,
      timeoutMs: 30_000
    }));
  });

  test("confirms descriptor-backed Advanced toggle commands with existing state", async () => {
    const store = readyDeviceStore(false);
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_switch", "on"),
      advancedCommand("identifier_switch", "off")
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        store.observe(received(deviceEventFrame(
          input.command,
          input.command === "on" ? "2026-08-25T00:00:01Z" : "2026-08-25T00:00:02Z"
        )));
        return {
          state: "ACCEPTED" as const,
          transport: "advanced" as const,
          acceptedAtMs: Date.now()
        };
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_advanced_toggle_on"))).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "device_event",
      transport: "advanced"
    });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(
      expect.objectContaining({ requireAdvanced: true, command: "on" })
    );

    await expect(service.execute(command("off", "request_advanced_toggle_off"))).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "device_event",
      transport: "advanced"
    });
  });

  test("requireAdvanced rejects on/off toggles without an exact Advanced descriptor", async () => {
    const store = readyDeviceStore(true);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => ({
        state: "ACCEPTED" as const,
        transport: "advanced" as const,
        acceptedAtMs: Date.now()
      }))
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        ...command("on", "request_require_advanced_toggle_no_descriptor"),
        requireAdvanced: true
      })
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("requireAdvanced on/off uses the exact descriptor before observed toggles", async () => {
    const store = readyDeviceStore(true);
    observeAdvancedCatalog(store, [
      advancedCommand("identifier_switch", "on", { capabilityVersion: 7 }),
      advancedCommand("identifier_switch", "off")
    ]);
    const executeDeviceAction = vi.fn(async (input: DeviceActionExecutionInput) => {
      store.observe(received(deviceEventFrame(
        input.command,
        "2026-08-25T00:00:01Z"
      )));
      return {
        state: "ACCEPTED" as const,
        transport: "advanced" as const,
        acceptedAtMs: Date.now()
      };
    });
    const executor: SafeCommandExecutor = { executeDeviceAction };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute({
        ...command("on", "request_require_advanced_toggle_descriptor"),
        requireAdvanced: true
      })
    ).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "device_event",
      transport: "advanced"
    });
    const action = executeDeviceAction.mock.calls[0]?.[0];
    expect(action).toMatchObject({
      capability: "identifier_switch",
      capabilityVersion: 7,
      command: "on",
      requireAdvanced: true
    });
    expect(action).not.toHaveProperty("controlId");
    expect(action).not.toHaveProperty("controlLabel");
    expect(action).not.toHaveProperty("nativeCommand");
  });

  test("does not confirm a transient state that reverses before browser interaction completes", async () => {
    const store = readyDeviceStore();
    const resync = vi.fn(async () => undefined);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => {
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
        store.observe(received(deviceEventFrame("off", "2026-08-25T00:00:02Z")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 10,
      resync
    });

    await expect(service.execute(command("on", "request_030"))).rejects.toMatchObject({
      code: "command_confirmation_timeout"
    });
    expect(resync).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot().devices[0]?.states.find((state) => state.attribute === "switch")?.value
    ).toBe("off");
  });

  test("requires the requested push state to remain stable after browser interaction", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
        })
      },
      timeoutMs: 1_000,
      confirmationStabilityMs: 500,
      resync
    });

    try {
      const result = service.execute(command("on", "request_031"));
      const rejected = expect(result).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
      await vi.advanceTimersByTimeAsync(100);
      store.observe(received(deviceEventFrame("off", "2026-08-25T00:00:02Z")));
      await vi.advanceTimersByTimeAsync(901);

      await rejected;
      expect(resync).toHaveBeenCalledOnce();
      expect(resync).toHaveBeenCalledWith({ deviceId: "dev_001",
        switchTarget: { component: "main", capability: "identifier_switch" } });
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not let timeout resync bypass the configured stability window", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
      return undefined;
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 1_000,
      confirmationStabilityMs: 500,
      resync
    });

    try {
      const result = service.execute(command("on", "request_032"));
      const rejected = expect(result).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
      await vi.advanceTimersByTimeAsync(1_001);
      store.observe(received(deviceEventFrame("off", "2026-08-25T00:00:02Z")));
      await vi.advanceTimersByTimeAsync(500);

      await rejected;
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("binds switch commands to the matching observed toggle and preserves its exact web command", async () => {
    const store = readyDeviceStore(false);
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_toggle001",
        label: "Secondary outlet",
        commands: ["switchOn", "switchOff"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        store.observe(received(deviceEventFrame(
          input.command,
          input.command === "on" ? "2026-08-25T00:00:01Z" : "2026-08-25T00:00:02Z"
        )));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_028"))).resolves.toMatchObject({
      status: "confirmed"
    });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      controlId: "identifier_toggle001",
      controlLabel: "Secondary outlet",
      nativeCommand: "switchOn"
    }));

    await expect(service.execute(command("off", "request_028_off"))).resolves.toMatchObject({
      status: "confirmed"
    });
    expect(executor.executeDeviceAction).toHaveBeenLastCalledWith(expect.objectContaining({
      controlId: "identifier_toggle001",
      controlLabel: "Secondary outlet",
      nativeCommand: "switchOff"
    }));
  });

  test("rejects on and off when no observed safe toggle control exists", async () => {
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const service = new SafeCommandService({
      devices: readyDeviceStore(false),
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_unobserved_on"))).rejects.toMatchObject({
      code: "invalid_control_id"
    });
    await expect(service.execute(command("off", "request_unobserved_off"))).rejects.toMatchObject({
      code: "invalid_control_id"
    });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("uses Cake's canonical native token for a metadata-free observed toggle", async () => {
    const store = readyDeviceStore(false);
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_toggle_ui_only",
        label: "Power"
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        expect(input.nativeCommand).toBe("on");
        expect(input.controlId).toBe("identifier_toggle_ui_only");
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_ui_only_on"))).resolves.toMatchObject({
      status: "confirmed"
    });
  });

  test("permits only an observed action direction except for a current-state no-op", async () => {
    const store = readyDeviceStore(false);
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "action:main:identifier_switch:switch",
        label: "Power",
        commands: ["on"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        store.observe(
          received(
            deviceEventFrame(
              input.command,
              "2026-08-25T00:00:01Z"
            )
          )
        );
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(
      service.execute(command("off", "request_action_noop_off"))
    ).resolves.toMatchObject({ status: "already_confirmed" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();

    await expect(
      service.execute(command("on", "request_action_observed_on"))
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(executor.executeDeviceAction).toHaveBeenCalledTimes(1);

    await expect(
      service.execute(command("off", "request_action_unseen_off"))
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executor.executeDeviceAction).toHaveBeenCalledTimes(1);
  });

  test("deduplicates identical client request ids and rejects conflicting reuse", async () => {
    const store = readyDeviceStore();
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => {
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    const first = service.execute(command("on", "request_002"));
    const duplicate = service.execute(command("on", "request_002"));

    await expect(first).resolves.toEqual(await duplicate);
    expect(executor.executeDeviceAction).toHaveBeenCalledTimes(1);
    await expect(service.execute(command("off", "request_002"))).rejects.toMatchObject({
      code: "client_request_conflict"
    });
  });

  test("rejects disconnected, unknown, offline, and unsupported targets before UI interaction", async () => {
    const store = readyDeviceStore();
    const executor: SafeCommandExecutor = { executeDeviceAction: vi.fn(async () => undefined) };
    const disconnected = connectedStatus();
    disconnected.update({ state: "RECONNECTING", pushConnected: false });
    const service = new SafeCommandService({
      devices: store,
      status: disconnected,
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_003"))).rejects.toMatchObject({
      code: "bridge_not_connected"
    });

    const connected = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });
    await expect(
      connected.execute({ ...command("on", "request_004"), deviceId: "dev_999" })
    ).rejects.toMatchObject({ code: "device_not_found" });
    await expect(
      connected.execute({ ...command("on", "request_005"), command: "unlock" })
    ).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("rejects commands when the SmartThings push stream is stale before UI interaction", async () => {
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => undefined)
    };
    const status = connectedStatus();
    status.update({ lastPushAtMs: Date.now() - 120_001 });
    const service = new SafeCommandService({
      devices: readyDeviceStore(),
      status,
      executor,
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(command("on", "request_stale_push"))).rejects.toMatchObject({
      code: "bridge_not_connected"
    });
    expect(executor.executeDeviceAction).not.toHaveBeenCalled();
  });

  test("times out without push confirmation and requests a full resync", async () => {
    const store = readyDeviceStore();
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 10,
      resync
    });

    await expect(service.execute(command("on", "request_006"))).rejects.toMatchObject({
      code: "command_confirmation_timeout"
    });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("runs one on-demand snapshot refresh before the final timeout and keeps listening for push", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 30_000,
      resyncAfterMs: 1_000,
      resync
    });

    try {
      const result = service.execute(command("on", "request_advanced_refresh"));
      await vi.advanceTimersByTimeAsync(1_001);
      expect(resync).toHaveBeenCalledTimes(1);

      store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:03Z")));
      await expect(result).resolves.toMatchObject({
        status: "confirmed",
        confirmation: "device_event"
      });
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("accepts matching state from the one-shot Advanced snapshot refresh", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observeAdvancedDeviceSnapshot({
        items: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            status: {
              components: {
                main: {
                  identifier_switch: {
                    switch: {
                      value: "on",
                      timestamp: "2026-08-25T00:00:04Z"
                    }
                  }
                }
              }
            }
          }
        ]
      });
      return undefined;
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 30_000,
      resyncAfterMs: 1_000,
      resync
    });

    try {
      const result = service.execute(command("on", "request_advanced_confirm"));
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(result).resolves.toMatchObject({
        status: "confirmed",
        confirmation: "inventory_snapshot"
      });
      expect(resync).toHaveBeenCalledOnce();
      expect(resync).toHaveBeenCalledWith({ deviceId: "dev_001",
        switchTarget: { component: "main", capability: "identifier_switch" } });
    } finally {
      vi.useRealTimers();
    }
  });

  test("enforces the final confirmation timeout even when the early snapshot refresh hangs", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const never = new Promise<CommandResyncEvidence | undefined>(() => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 30_000,
      resyncAfterMs: 1_000,
      resync: vi.fn(() => never)
    });

    try {
      let failure: unknown;
      void service.execute(command("on", "request_hanging_refresh")).catch((error) => {
        failure = error;
      });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(failure).toMatchObject({ code: "command_confirmation_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("accepts the requested switch state from the timeout full snapshot resync", async () => {
    const store = readyDeviceStore();
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(sent('429["find","api/device/status",{}]'));
      store.observe(
        received(
          '439[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"on","unit":null,"timestamp":"2026-08-25T00:00:02Z"}]]'
        )
      );
      return undefined;
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 10,
      resync
    });

    await expect(service.execute(command("on", "request_029"))).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot"
    });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("starts the confirmation timeout after browser interaction completes", async () => {
    vi.useFakeTimers();
    let finishInteraction: () => void = () => undefined;
    const interaction = new Promise<void>((resolve) => {
      finishInteraction = resolve;
    });
    const service = new SafeCommandService({
      devices: readyDeviceStore(),
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(() => interaction) },
      timeoutMs: 10,
      resync: vi.fn(async () => undefined)
    });

    try {
      const result = service.execute(command("on", "request_007"));
      let settled = false;
      void result.finally(() => {
        settled = true;
      }).catch(() => undefined);

      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      finishInteraction();
      await vi.advanceTimersByTimeAsync(11);
      await expect(result).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("confirms number, media, and fan commands with exact newer state values", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_frequency",
        label: "Detection frequency",
        attributeName: "detectionFrequency",
        min: 0,
        max: 3600
      }),
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_percent",
        label: "Percent",
        attributeName: "percent",
        min: 0,
        max: 100
      }),
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_volume",
        label: "Volume",
        attributeName: "volume",
        min: 0,
        max: 100
      }),
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_mute",
        label: "Mute",
        attributeName: "mute",
        commands: ["mute", "unmute"]
      }),
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_fan_mode",
        label: "Fan mode",
        attributeName: "fanMode",
        options: ["normal", "auto"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        if (input.command === "setNumber") {
          const attribute = input.attribute === "percent" ? "percent" : "detectionFrequency";
          const value = input.attribute === "percent" ? 55 : 42;
          store.observe(received(deviceEventFrame(value, "2026-08-25T00:00:01Z", attribute)));
        }
        if (input.command === "setVolume") {
          store.observe(received(deviceEventFrame(12, "2026-08-25T00:00:02Z", "volume")));
        }
        if (input.command === "mute") {
          store.observe(received(deviceEventFrame("muted", "2026-08-25T00:00:03Z", "mute")));
        }
        if (input.command === "setFanMode") {
          store.observe(received(deviceEventFrame("auto", "2026-08-25T00:00:04Z", "fanMode")));
        }
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setNumber", "request_008", {
      attribute: "detectionFrequency",
      arguments: [42],
      controlId: "identifier_frequency"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setNumber", "request_008b", {
      attribute: "percent",
      arguments: [55],
      controlId: "identifier_percent"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setVolume", "request_009", {
      attribute: "volume",
      arguments: [12],
      controlId: "identifier_volume"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("mute", "request_010", {
      attribute: "mute",
      arguments: [],
      controlId: "identifier_mute"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setFanMode", "request_011", {
      attribute: "fanMode",
      arguments: ["auto"],
      controlId: "identifier_fan_mode"
    }))).resolves.toMatchObject({ status: "confirmed" });
  });

  test("requires and executes the exact observed playback control", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_play",
        label: "Play",
        capabilityId: "identifier_mediaPlayback",
        attributeName: "playbackStatus",
        commands: ["play"]
      }),
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_track",
        label: "Track control",
        capabilityId: "identifier_mediaTrackControl",
        attributeName: "supportedTrackControlCommands",
        possibleStates: [
          { status: "next", label: "Next track", command: "nextTrack" }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        if (input.command === "play") {
          store.observe(received(deviceEventFrame(
            "playing",
            "2026-08-25T00:00:01Z",
            "playbackStatus",
            "dev_001",
            "identifier_mediaPlayback"
          )));
        }
        if (input.command === "nextTrack") {
          store.observe(received(deviceEventFrame(
            { title: "Next" },
            "2026-08-25T00:00:02Z",
            "audioTrackData",
            "dev_001",
            "identifier_mediaTrackControl"
          )));
        }
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("play", "request_play_001", {
      attribute: "playbackStatus",
      arguments: [],
      controlId: "identifier_play",
      controlLabel: "Play",
      capability: "identifier_mediaPlayback"
    }))).resolves.toMatchObject({ status: "confirmed" });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      command: "play",
      controlId: "identifier_play",
      controlLabel: "Play"
    }));

    await expect(service.execute(deviceCommand("nextTrack", "request_track_001", {
      attribute: "supportedTrackControlCommands",
      arguments: [],
      controlId: "identifier_track",
      controlLabel: "Track control",
      capability: "identifier_mediaTrackControl"
    }))).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt",
      lifecycle: "ACCEPTED_UNCONFIRMED"
    });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      command: "nextTrack",
      controlId: "identifier_track",
      optionLabel: "Next track",
      optionCommand: "nextTrack"
    }));

    await expect(service.execute(deviceCommand("play", "request_play_002", {
      attribute: "playbackStatus",
      arguments: [],
      capability: "identifier_mediaPlayback"
    }))).rejects.toMatchObject({ code: "invalid_control_id" });
  });

  test("executes observed media source repeat and shuffle controls with exact confirmation", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_source",
        label: "Source",
        capabilityId: "identifier_mediaInputSource",
        attributeName: "inputSource",
        command: "setInputSource",
        options: ["Bluetooth", "Wi-Fi"],
        optionLabels: { Bluetooth: "Bluetooth", "Wi-Fi": "Wi-Fi" }
      }),
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_repeat",
        label: "Repeat",
        capabilityId: "identifier_mediaPlaybackRepeat",
        attributeName: "repeatMode",
        command: "setRepeat",
        options: ["off", "all"],
        optionLabels: { off: "Off", all: "All" }
      }),
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_shuffle",
        label: "Shuffle",
        capabilityId: "identifier_mediaPlaybackShuffle",
        attributeName: "shuffle",
        commands: ["setShuffle"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        if (input.command === "setInputSource") {
          expect(input.nativeCommand).toBe("setInputSource");
          expect(input.optionLabel).toBe("Bluetooth");
          store.observe(received(deviceEventFrame(
            "Bluetooth",
            "2026-08-25T00:00:01Z",
            "inputSource",
            "dev_001",
            "identifier_mediaInputSource"
          )));
        }
        if (input.command === "setRepeat") {
          expect(input.nativeCommand).toBe("setRepeat");
          expect(input.optionLabel).toBe("All");
          store.observe(received(deviceEventFrame(
            "all",
            "2026-08-25T00:00:02Z",
            "repeatMode",
            "dev_001",
            "identifier_mediaPlaybackRepeat"
          )));
        }
        if (input.command === "setShuffle") {
          expect(input.nativeCommand).toBe("setShuffle");
          store.observe(received(deviceEventFrame(
            true,
            "2026-08-25T00:00:03Z",
            "shuffle",
            "dev_001",
            "identifier_mediaPlaybackShuffle"
          )));
        }
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setInputSource", "request_source_001", {
      attribute: "inputSource",
      arguments: ["Bluetooth"],
      capability: "identifier_mediaInputSource",
      controlId: "identifier_source"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setRepeat", "request_repeat_001", {
      attribute: "repeatMode",
      arguments: ["all"],
      capability: "identifier_mediaPlaybackRepeat",
      controlId: "identifier_repeat"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setShuffle", "request_shuffle_001", {
      attribute: "shuffle",
      arguments: [true],
      capability: "identifier_mediaPlaybackShuffle",
      controlId: "identifier_shuffle"
    }))).resolves.toMatchObject({ status: "confirmed" });
  });

  test("confirms string shuffle states with the current SmartThings vocabulary", async () => {
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame(
      "off",
      "2026-08-25T00:00:00.500Z",
      "shuffle",
      "dev_001",
      "identifier_mediaPlaybackShuffle"
    )));
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_shuffle",
        label: "Shuffle",
        capabilityId: "identifier_mediaPlaybackShuffle",
        attributeName: "shuffle",
        commands: ["setShuffle"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        expect(input.command).toBe("setShuffle");
        expect(input.nativeCommand).toBe("setShuffle");
        store.observe(received(deviceEventFrame(
          "on",
          "2026-08-25T00:00:01Z",
          "shuffle",
          "dev_001",
          "identifier_mediaPlaybackShuffle"
        )));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setShuffle", "request_shuffle_string", {
      attribute: "shuffle",
      arguments: [true],
      capability: "identifier_mediaPlaybackShuffle",
      controlId: "identifier_shuffle"
    }))).resolves.toMatchObject({ status: "confirmed" });
  });

  test("rejects unobserved or invalid media source repeat and shuffle commands", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_source",
        label: "Source",
        capabilityId: "identifier_mediaInputSource",
        attributeName: "inputSource",
        options: ["Bluetooth"],
        command: "setInputSource"
      }),
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_shuffle",
        label: "Shuffle",
        capabilityId: "identifier_mediaPlaybackShuffle",
        attributeName: "shuffle",
        commands: ["setShuffle"]
      })
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setInputSource", "request_source_bad", {
      attribute: "inputSource",
      arguments: ["HDMI"],
      capability: "identifier_mediaInputSource",
      controlId: "identifier_source"
    }))).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(service.execute(deviceCommand("setRepeat", "request_repeat_missing", {
      attribute: "repeatMode",
      arguments: ["all"],
      capability: "identifier_mediaPlaybackRepeat"
    }))).rejects.toMatchObject({ code: "invalid_control_id" });
    await expect(service.execute(deviceCommand("setShuffle", "request_shuffle_bad", {
      attribute: "shuffle",
      arguments: ["true"],
      capability: "identifier_mediaPlaybackShuffle",
      controlId: "identifier_shuffle"
    }))).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  test("never substitutes inverse observed commands on the native path", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_unmute_exact",
        label: "Mute",
        attributeName: "mute",
        commands: ["mute", "unmute"]
      }),
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_stop_exact",
        label: "Stop",
        capabilityId: "identifier_mediaPlayback",
        attributeName: "playbackStatus",
        commands: ["pause", "stop"]
      })
    ]);
    store.observe(received(deviceEventFrame("muted", "2026-08-25T00:00:00.500Z", "mute")));
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        if (input.command === "unmute") {
          expect(input.nativeCommand).toBe("unmute");
          store.observe(received(deviceEventFrame("unmuted", "2026-08-25T00:00:01Z", "mute")));
        }
        if (input.command === "stop") {
          expect(input.nativeCommand).toBe("stop");
          store.observe(received(deviceEventFrame(
            "stopped",
            "2026-08-25T00:00:02Z",
            "playbackStatus",
            "dev_001",
            "identifier_mediaPlayback"
          )));
        }
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("unmute", "request_unmute_exact", {
      attribute: "mute",
      arguments: [],
      controlId: "identifier_unmute_exact"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("stop", "request_stop_exact", {
      attribute: "playbackStatus",
      arguments: [],
      capability: "identifier_mediaPlayback",
      controlId: "identifier_stop_exact"
    }))).resolves.toMatchObject({ status: "confirmed" });
  });

  test("requires observed enumerated controls and exact option pushes for setOption", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_enum001",
        label: "Mode",
        attributeName: "mode",
        command: "setMode",
        options: ["eco", "auto"]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async () => {
        store.observe(received(deviceEventFrame("eco", "2026-08-25T00:00:01Z", "mode")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setOption", "request_021", {
      attribute: "mode",
      arguments: ["eco"],
      controlId: "identifier_enum001",
      controlLabel: "Mode"
    }))).resolves.toMatchObject({ status: "confirmed" });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      command: "setOption",
      controlId: "identifier_enum001",
      controlLabel: "Mode",
      attribute: "mode",
      nativeCommand: "setMode"
    }));

    await expect(service.execute(deviceCommand("setOption", "request_022", {
      attribute: "mode",
      arguments: ["away"],
      controlId: "identifier_enum001"
    }))).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(service.execute(deviceCommand("setOption", "request_023", {
      attribute: "mode",
      arguments: ["eco"]
    }))).rejects.toMatchObject({ code: "invalid_control_id" });
  });

  test("uses possibleStates status for setOption confirmation and passes observed label and command to the executor", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_enum002",
        label: "Mode",
        attributeName: "mode",
        possibleStates: [
          { status: "cool", label: "Cooling", command: "setCool" },
          { status: "windFree", label: "Wind free", command: "setMode" }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        expect(input.optionLabel).toBe("Wind free");
        expect(input.optionCommand).toBe("setMode");
        store.observe(received(deviceEventFrame("windFree", "2026-08-25T00:00:01Z", "mode")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setOption", "request_028", {
      attribute: "mode",
      arguments: ["windFree"],
      controlId: "identifier_enum002"
    }))).resolves.toMatchObject({ status: "confirmed" });
    expect(executor.executeDeviceAction).toHaveBeenCalledWith(expect.objectContaining({
      command: "setOption",
      arguments: ["windFree"],
      optionLabel: "Wind free",
      optionCommand: "setMode"
    }));

    await expect(service.execute({
      ...deviceCommand("setOption", "request_029", {
        attribute: "mode",
        arguments: ["windFree"],
        controlId: "identifier_enum002"
      }),
      optionLabel: "Injected"
    })).rejects.toMatchObject({ code: "unknown_key" });
  });

  test("passes observed possibleStates mapping for a control-bound fan mode", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("ENUMERATED", "enumerated", {
        swatchId: "identifier_enumfan",
        label: "Fan mode",
        attributeName: "fanMode",
        possibleStates: [
          { status: "auto", label: "Auto", command: "setAuto" },
          { status: "sleep", label: "Sleep", command: "setSleep" }
        ]
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        expect(input.optionLabel).toBe("Sleep");
        expect(input.optionCommand).toBe("setSleep");
        store.observe(received(deviceEventFrame("sleep", "2026-08-25T00:00:01Z", "fanMode")));
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("setFanMode", "request_030", {
      attribute: "fanMode",
      arguments: ["sleep"],
      controlId: "identifier_enumfan"
    }))).resolves.toMatchObject({ status: "confirmed" });
  });

  test("executes only observed cover controls and confirms matching newer state", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_open001",
        label: "Open shade",
        attributeName: "windowShade",
        commands: ["openShade"]
      }),
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_position001",
        label: "Shade level",
        attributeName: "shadeLevel",
        command: "setPosition",
        min: 0,
        max: 100,
        step: 1
      })
    ]);
    const executor: SafeCommandExecutor = {
      executeDeviceAction: vi.fn(async (input) => {
        if (input.command === "openShade") {
          store.observe(received(deviceEventFrame("open", "2026-08-25T00:00:01Z", "windowShade")));
        }
        if (input.command === "setPosition") {
          store.observe(received(deviceEventFrame(45, "2026-08-25T00:00:02Z", "shadeLevel")));
        }
      })
    };
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor,
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("openShade", "request_024", {
      attribute: "windowShade",
      arguments: [],
      controlId: "identifier_open001"
    }))).resolves.toMatchObject({ status: "confirmed" });
    await expect(service.execute(deviceCommand("setPosition", "request_025", {
      attribute: "shadeLevel",
      arguments: [45],
      controlId: "identifier_position001"
    }))).resolves.toMatchObject({ status: "confirmed" });

    await expect(service.execute(deviceCommand("setPosition", "request_026", {
      attribute: "shadeLevel",
      arguments: [150],
      controlId: "identifier_position001"
    }))).rejects.toMatchObject({ code: "invalid_arguments" });
  });

  test("rejects dangerous cover-shaped commands even when a control is observed", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_lock001",
        label: "Open door lock",
        capabilityId: "lock",
        attributeName: "lock",
        commands: ["open"]
      })
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("open", "request_027", {
      attribute: "lock",
      arguments: [],
      controlId: "identifier_lock001",
      capability: "lock"
    }))).rejects.toMatchObject({ code: "unsupported_command" });
  });

  test.each([
    ["doorLock", "Door lock"],
    ["lockState", "Lock state"],
    ["garageDoor", "Garage door"],
    ["valveState", "Valve state"],
    ["safeToggle", "문 열기"],
    ["safeToggle", "밸브 제어"],
    ["safeToggle", "현관문"],
    ["safeToggle", "대문"]
  ])("rejects dangerous compound or localized controls: %s / %s", async (attribute, label) => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_danger001",
        label,
        capabilityId: "identifier_capability_custom",
        attributeName: attribute,
        commands: ["press"]
      })
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute(deviceCommand("press", "request_027b", {
      attribute,
      arguments: [],
      controlId: "identifier_danger001",
      capability: "identifier_capability_custom"
    }))).rejects.toMatchObject({ code: "unsupported_command" });
  });

  test("rejects stale or wrong-device confirmations for generic device commands", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("SLIDER", "slider", {
        swatchId: "identifier_frequency_stale",
        label: "Detection frequency",
        attributeName: "detectionFrequency",
        min: 0,
        max: 3600
      })
    ]);
    const resync = vi.fn(async () => undefined);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(received(deviceEventFrame(42, "2026-08-24T23:59:59Z", "detectionFrequency")));
          store.observe(received(deviceEventFrame(42, "2026-08-25T00:00:01Z", "detectionFrequency", "dev_999")));
        })
      },
      timeoutMs: 10,
      resync
    });

    await expect(service.execute(deviceCommand("setNumber", "request_012", {
      attribute: "detectionFrequency",
      arguments: [42],
      controlId: "identifier_frequency_stale"
    }))).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("accepts refresh without caller-supplied component metadata or a persistent state", async () => {
    const store = readyDeviceStore();
    observeRefreshControl(store);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          store.observe(received(deviceEventFrame(31, "2026-08-25T00:00:01Z", "detectionFrequency")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "device",
      targetId: "dev_001",
      command: "refresh",
      arguments: [],
      clientRequestId: "request_018"
    })).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt"
    });
  });

  test("does not run an Advanced resync merely to confirm stateless refresh", async () => {
    const store = readyDeviceStore();
    observeRefreshControl(store);
    const resync = vi.fn(async () => inventoryEvidence());
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 50,
      resyncAfterMs: 0,
      resync
    });

    await expect(service.execute(refreshCommand("request_refresh_snapshot"))).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt"
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test("does not consult stale snapshot evidence for stateless refresh", async () => {
    const store = readyDeviceStore();
    observeRefreshControl(store);
    const resync = vi.fn(async () => ({
      source: "advanced_inventory" as const,
      authoritativeSnapshot: true,
      startedAtMs: 1_000
    }));
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => undefined)
      },
      timeoutMs: 10,
      resyncAfterMs: 0,
      resync
    });

    await expect(
      service.execute(refreshCommand("request_refresh_stale_snapshot"))
    ).resolves.toMatchObject({ status: "accepted_unconfirmed" });
    expect(resync).not.toHaveBeenCalled();
  });

  test("returns accepted-unconfirmed for a stateless press without waiting for a state", async () => {
    const store = readyDeviceStore();
    observeDeviceDetails(store, [
      detailSwatch("BUTTON", "button", {
        swatchId: "identifier_button001",
        label: "Ping",
        attributeName: "button",
        commands: ["press"]
      })
    ]);
    const resync = vi.fn(async () => inventoryEvidence());
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => ({
          state: "ACCEPTED" as const,
          transport: "advanced" as const,
          acceptedAtMs: Date.now()
        }))
      },
      timeoutMs: 10,
      resyncAfterMs: 0,
      resync
    });

    await expect(service.execute(deviceCommand("press", "request_press_no_snapshot", {
      attribute: "button",
      arguments: [],
      controlId: "identifier_button001"
    }))).resolves.toMatchObject({
      status: "accepted_unconfirmed",
      confirmation: "accepted_receipt",
      lifecycle: "ACCEPTED_UNCONFIRMED",
      transport: "advanced"
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "on",
      setup: (store: DeviceStore) => store,
      request: () => command("on", "request_no_stateless_on")
    },
    {
      name: "off",
      setup: (store: DeviceStore) => {
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
        return store;
      },
      request: () => command("off", "request_no_stateless_off")
    },
    {
      name: "setNumber slider",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("SLIDER", "slider", {
            swatchId: "identifier_frequency_snapshot",
            label: "Detection frequency",
            attributeName: "detectionFrequency",
            min: 0,
            max: 3600
          })
        ]);
        return store;
      },
      request: () => deviceCommand("setNumber", "request_no_stateless_number", {
        attribute: "detectionFrequency",
        arguments: [42],
        controlId: "identifier_frequency_snapshot"
      })
    },
    {
      name: "setVolume slider",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("SLIDER", "slider", {
            swatchId: "identifier_volume_snapshot",
            label: "Volume",
            attributeName: "volume",
            min: 0,
            max: 100
          })
        ]);
        return store;
      },
      request: () => deviceCommand("setVolume", "request_no_stateless_volume", {
        attribute: "volume",
        arguments: [12],
        controlId: "identifier_volume_snapshot"
      })
    },
    {
      name: "media",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("BUTTON", "button", {
            swatchId: "identifier_play_snapshot",
            label: "Play",
            capabilityId: "identifier_mediaPlayback",
            attributeName: "playbackStatus",
            commands: ["play"]
          })
        ]);
        return store;
      },
      request: () => deviceCommand("play", "request_no_stateless_media", {
        attribute: "playbackStatus",
        arguments: [],
        capability: "identifier_mediaPlayback",
        controlId: "identifier_play_snapshot"
      })
    },
    {
      name: "cover button",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("BUTTON", "button", {
            swatchId: "identifier_open_snapshot",
            label: "Open shade",
            attributeName: "windowShade",
            commands: ["openShade"]
          })
        ]);
        return store;
      },
      request: () => deviceCommand("openShade", "request_no_stateless_cover", {
        attribute: "windowShade",
        arguments: [],
        controlId: "identifier_open_snapshot"
      })
    },
    {
      name: "setPosition cover slider",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("SLIDER", "slider", {
            swatchId: "identifier_position_snapshot",
            label: "Shade level",
            attributeName: "shadeLevel",
            command: "setPosition",
            min: 0,
            max: 100
          })
        ]);
        return store;
      },
      request: () => deviceCommand("setPosition", "request_no_stateless_position", {
        attribute: "shadeLevel",
        arguments: [45],
        controlId: "identifier_position_snapshot"
      })
    },
    {
      name: "setOption",
      setup: (store: DeviceStore) => {
        observeDeviceDetails(store, [
          detailSwatch("ENUMERATED", "enumerated", {
            swatchId: "identifier_mode_snapshot",
            label: "Mode",
            attributeName: "mode",
            command: "setMode",
            options: ["eco", "auto"]
          })
        ]);
        return store;
      },
      request: () => deviceCommand("setOption", "request_no_stateless_option", {
        attribute: "mode",
        arguments: ["eco"],
        controlId: "identifier_mode_snapshot"
      })
    }
  ])("does not let %s use the stateless refresh snapshot policy", async ({ setup, request }) => {
    vi.useFakeTimers();
    const store = setup(readyDeviceStore());
    const resync = vi.fn(async () => inventoryEvidence());
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 10,
      resyncAfterMs: 0,
      resync
    });

    try {
      const failed = expect(service.execute(request())).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
      await vi.advanceTimersByTimeAsync(11);
      await failed;
      // Early + final bounded read; neither metadata-only response confirms control.
      expect(resync).toHaveBeenCalledTimes(2);
    } finally { store.close(); vi.useRealTimers(); }
  });

  test.each([
    ["unavailable", async () => deviceStatusEvidence()],
    ["failed", async () => {
      throw new Error("advanced_snapshot_unavailable");
    }]
  ])("does not depend on %s refresh resync for a stateless receipt", async (_name, resyncImpl) => {
    const store = readyDeviceStore();
    observeRefreshControl(store);
    const resync = vi.fn(resyncImpl);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 10,
      resyncAfterMs: 0,
      resync
    });

    await expect(
      service.execute(refreshCommand("request_refresh_resync_fail"))
    ).resolves.toMatchObject({ status: "accepted_unconfirmed" });
    expect(resync).not.toHaveBeenCalled();
  });

  test("does not resync or confirm refresh when browser execution fails", async () => {
    const store = readyDeviceStore();
    observeRefreshControl(store);
    const resync = vi.fn(async () => inventoryEvidence());
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeDeviceAction: vi.fn(async () => {
          throw new Error("native ack failed");
        })
      },
      timeoutMs: 50,
      resyncAfterMs: 0,
      resync
    });

    await expect(service.execute(refreshCommand("request_refresh_exec_fail"))).rejects.toMatchObject({
      code: "command_execution_failed"
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test("executes scenes only after a newer matching action state", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_013"
    })).resolves.toMatchObject({ confirmation: "device_event" });
  });

  test("confirms an already-satisfied scene only after execution and authoritative resync", async () => {
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    let sceneCompletedAtMs = 0;
    const executeScene = vi.fn(async () => {
      sceneCompletedAtMs = Date.now();
    });
    const resync = vi.fn(async () => inventoryEvidence(sceneCompletedAtMs));
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeScene },
      timeoutMs: 50,
      resyncAfterMs: 0,
      resync
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_scene_presatisfied_snapshot"
    })).resolves.toMatchObject({
      status: "confirmed",
      confirmation: "inventory_snapshot"
    });
    expect(executeScene).toHaveBeenCalledTimes(1);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test("rejects already-satisfied scene snapshot evidence that started before execution completed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(sent('425["find","api/device/status",{}]'));
      store.observe(
        received(
          '435[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"on","unit":null,"timestamp":"2026-08-25T00:00:02Z"}]]'
        )
      );
      return inventoryEvidence(1_000);
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          vi.setSystemTime(2_000);
        })
      },
      timeoutMs: 10,
      resyncAfterMs: 0,
      resync
    });

    try {
      const result = service.execute({
        targetType: "scene",
        targetId: "identifier_scene001",
        command: "execute",
        arguments: [],
        clientRequestId: "request_scene_stale_snapshot"
      });
      const rejected = expect(result).rejects.toMatchObject({
        code: "command_confirmation_timeout"
      });
      await vi.advanceTimersByTimeAsync(11);
      await rejected;
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps matching scene event evidence that arrives during insufficient post-action resync", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:02Z")));
      return inventoryEvidence(1_000);
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          vi.setSystemTime(2_000);
        })
      },
      timeoutMs: 30,
      resync
    });

    try {
      const result = service.execute({
        targetType: "scene",
        targetId: "identifier_scene001",
        command: "execute",
        arguments: [],
        clientRequestId: "request_scene_resync_event_preserved"
      });
      await vi.advanceTimersByTimeAsync(31);
      await expect(result).resolves.toMatchObject({
        status: "confirmed",
        confirmation: "device_event"
      });
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("times out an already-satisfied scene when post-action resync hangs", async () => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const never = new Promise<CommandResyncEvidence | undefined>(() => undefined);
    const resync = vi.fn(() => never);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeScene: vi.fn(async () => undefined) },
      timeoutMs: 30,
      resync
    });

    try {
      let failure: unknown;
      void service.execute({
        targetType: "scene",
        targetId: "identifier_scene001",
        command: "execute",
        arguments: [],
        clientRequestId: "request_scene_hanging_resync"
      }).catch((error) => {
        failure = error;
      });
      await vi.advanceTimersByTimeAsync(31);
      await Promise.resolve();
      expect(failure).toMatchObject({ code: "command_confirmation_timeout" });
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps waiting when an already-satisfied scene resync no longer matches every expected state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(received(deviceEventFrame("off", "2026-08-25T00:00:02Z")));
      setTimeout(() => {
        store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:03Z")));
      }, 5);
      return inventoryEvidence(2_000);
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          vi.setSystemTime(2_000);
        })
      },
      timeoutMs: 30,
      resync
    });

    try {
      const result = service.execute({
        targetType: "scene",
        targetId: "identifier_scene001",
        command: "execute",
        arguments: [],
        clientRequestId: "request_scene_resync_mismatch_then_event"
      });
      await vi.advanceTimersByTimeAsync(6);
      await expect(result).resolves.toMatchObject({
        status: "confirmed",
        confirmation: "device_event"
      });
      expect(resync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not resync or confirm an already-satisfied scene when execution fails", async () => {
    const store = readyDeviceStore();
    store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:00.500Z")));
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const resync = vi.fn(async () => inventoryEvidence());
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          throw new Error("scene click failed");
        })
      },
      timeoutMs: 50,
      resyncAfterMs: 0,
      resync
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_scene_exec_fail"
    })).rejects.toMatchObject({ code: "command_execution_failed" });
    expect(resync).not.toHaveBeenCalled();
  });

  test("does not confirm multi-action scenes until every expected state is observed or snapshotted", async () => {
    const store = readyDeviceStore();
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(sent('425["find","api/device/status",{}]'));
      store.observe(
        received(
          '435[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"on","unit":null,"timestamp":"2026-08-25T00:00:03Z"},{"deviceId":"dev_002","locationId":"loc_001","componentId":"main","capabilityId":"identifier_audioVolume","attributeName":"volume","value":64,"unit":null,"timestamp":"2026-08-25T00:00:03Z"}]]'
        )
      );
      return undefined;
    });
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001", "dev_002"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            },
            {
              component: "main",
              capability: "identifier_audioVolume",
              command: "setVolume",
              arguments: [{ integer: 64, type: "integer" }]
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z", "switch", "dev_001")));
          store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:02Z", "volume", "dev_002", "identifier_audioVolume")));
        })
      },
      timeoutMs: 20,
      resync
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_023"
    })).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(resync).toHaveBeenCalledOnce();
  });

  test("accumulates every expected scene state and clears a contradicted observed state", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001", "dev_002"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            },
            {
              component: "main",
              capability: "identifier_audioVolume",
              command: "setVolume",
              arguments: [{ integer: 64, type: "integer" }]
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z", "switch", "dev_001")));
          store.observe(received(deviceEventFrame("off", "2026-08-25T00:00:02Z", "switch", "dev_001")));
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:03Z", "switch", "dev_002")));
          store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:04Z", "volume", "dev_001", "identifier_audioVolume")));
          store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:05Z", "volume", "dev_002", "identifier_audioVolume")));
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:06Z", "switch", "dev_001")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_024"
    })).resolves.toMatchObject({ confirmation: "device_event" });
  });

  test("rebuilds scene evidence from inventory before accepting later expected events", async () => {
    const store = readyDeviceStore();
    let sequenceAfterB = 0;
    observeSceneSnapshot(store, [
      {
        command: {
          deviceId: "dev_001",
          component: "main",
          capability: "identifier_switch",
          command: "on",
          arguments: []
        }
      },
      {
        command: {
          deviceId: "dev_001",
          component: "main",
          capability: "identifier_audioVolume",
          command: "setVolume",
          arguments: [{ integer: 64, type: "integer" }]
        }
      }
    ]);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(sent('425["find","api/device/status",{}]'));
      store.observe(
        received(
          '435[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"off","unit":null,"timestamp":"2026-08-25T00:00:02Z"}]]'
        )
      );
      store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:03Z", "volume", "dev_001", "identifier_audioVolume")));
      sequenceAfterB = store.currentSequence();
      await new Promise((resolve) => setTimeout(resolve, 5));
      store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:04Z", "switch", "dev_001")));
      return undefined;
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:01Z", "switch", "dev_001")));
        })
      },
      timeoutMs: 20,
      resync
    });

    const result = await service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_026"
    });

    expect(resync).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ confirmation: "device_event" });
    expect(result.sequence).toBeGreaterThan(sequenceAfterB);
  });

  test("confirms multi-action scenes from a full resync snapshot only when every expected state matches", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001", "dev_002"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            },
            {
              component: "main",
              capability: "identifier_audioVolume",
              command: "setVolume",
              arguments: [{ integer: 64, type: "integer" }]
            }
          ]
        }
      }
    ]);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence | undefined> => {
      store.observe(sent('425["find","api/device/status",{}]'));
      store.observe(
        received(
          '435[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"on","unit":null,"timestamp":"2026-08-25T00:00:01Z"},{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_audioVolume","attributeName":"volume","value":64,"unit":null,"timestamp":"2026-08-25T00:00:01Z"},{"deviceId":"dev_002","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"on","unit":null,"timestamp":"2026-08-25T00:00:01Z"},{"deviceId":"dev_002","locationId":"loc_001","componentId":"main","capabilityId":"identifier_audioVolume","attributeName":"volume","value":64,"unit":null,"timestamp":"2026-08-25T00:00:01Z"}]]'
        )
      );
      return undefined;
    });
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeScene: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_025"
    })).resolves.toMatchObject({ confirmation: "inventory_snapshot" });
  });

  test("does not confirm scenes from unrelated same-location device traffic", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "on",
              arguments: []
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame("open", "2026-08-25T00:00:01Z", "contact")));
        })
      },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_019"
    })).rejects.toMatchObject({ code: "command_confirmation_timeout" });
  });

  test("confirms scene typed action arguments from primitive push values", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "identifier_switch",
              command: "setVolume",
              arguments: [{ integer: 64, type: "integer" }]
            },
            {
              component: "main",
              capability: "identifier_thermostatMode",
              command: "setThermostatMode",
              arguments: [{ string: "eco", type: "string" }]
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:01Z", "volume")));
          store.observe(received(deviceEventFrame("eco", "2026-08-25T00:00:02Z", "thermostatMode", "dev_001", "identifier_thermostatMode")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_021"
    })).resolves.toMatchObject({ confirmation: "device_event" });
  });

  test("confirms raw normalized scene action tokens against normalized push states", async () => {
    const aliases: Record<string, string> = {
      main: "identifier_main",
      switch: "identifier_switch",
      audioVolume: "identifier_audioVolume"
    };
    const store = readyDeviceStore(true, (value) => aliases[value] ?? value);
    observeSceneSnapshot(store, [
      {
        command: {
          devices: ["dev_001"],
          commands: [
            {
              component: "main",
              capability: "switch",
              command: "on",
              arguments: []
            },
            {
              component: "main",
              capability: "audioVolume",
              command: "setVolume",
              arguments: [{ integer: 64, type: "integer" }]
            }
          ]
        }
      }
    ]);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeScene: vi.fn(async () => {
          store.observe(received(deviceEventFrame(64, "2026-08-25T00:00:01Z", "volume", "dev_001", "audioVolume")));
          store.observe(received(deviceEventFrame("on", "2026-08-25T00:00:02Z", "switch", "dev_001", "switch")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_022"
    })).resolves.toMatchObject({ confirmation: "device_event" });
  });

  test("fails closed when scene actions do not expose an expected state", async () => {
    const store = readyDeviceStore();
    observeSceneSnapshot(store);
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: { executeScene: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "scene",
      targetId: "identifier_scene001",
      command: "execute",
      arguments: [],
      clientRequestId: "request_020"
    })).rejects.toMatchObject({ code: "command_confirmation_timeout" });
  });

  test("confirms location alarm commands from newer security arm-state inventory", async () => {
    const store = readyDeviceStore();
    observeLocationSnapshot(store, "DISARMED", "2026-08-25T00:00:00Z");
    const service = new SafeCommandService({
      devices: store,
      status: connectedStatus(),
      executor: {
        executeLocationAction: vi.fn(async () => {
          store.observe(received(securityEventFrame("ARMED_AWAY", "2026-08-25T00:00:01Z")));
        })
      },
      timeoutMs: 1_000,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({
      targetType: "location",
      targetId: "loc_001",
      command: "armAway",
      arguments: [],
      clientRequestId: "request_014"
    })).resolves.toMatchObject({ confirmation: "security_arm_state_event" });
  });

  test("validates generic command envelopes fail closed", async () => {
    const service = new SafeCommandService({
      devices: readyDeviceStore(),
      status: connectedStatus(),
      executor: { executeDeviceAction: vi.fn(async () => undefined) },
      timeoutMs: 20,
      resync: vi.fn(async () => undefined)
    });

    await expect(service.execute({ ...command("on", "request_015"), secret: "x" })).rejects.toMatchObject({ code: "unknown_key" });
    await expect(service.execute(deviceCommand("setNumber", "request_016", { attribute: "detectionFrequency", arguments: ["42"] }))).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(service.execute(deviceCommand("setNumber", "request_019", { attribute: "switch", arguments: [42] }))).rejects.toMatchObject({ code: "unsupported_command" });
    await expect(service.execute(deviceCommand("setFanMode", "request_020", { attribute: "temperature", arguments: ["auto"] }))).rejects.toMatchObject({ code: "unsupported_command" });
    await expect(service.execute({ targetType: "scene", targetId: "dev_001", command: "on", arguments: [], clientRequestId: "request_017" })).rejects.toMatchObject({ code: "unsupported_command" });
  });
});

function command(value: "on" | "off", clientRequestId: string) {
  return {
    deviceId: "dev_001",
    component: "main",
    capability: "identifier_switch",
    command: value,
    arguments: [],
    clientRequestId
  };
}

function aggregateCommand(value: "on" | "off", clientRequestId: string) {
  return { ...command(value, clientRequestId), component: "identifier_main" };
}

function advancedReceipts(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    state: "ACCEPTED" as const,
    transport: "advanced" as const,
    acceptedAtMs: index + 1
  }));
}

function deviceStatusEvidence(startedAtMs = Date.now()): CommandResyncEvidence {
  return {
    source: "advanced_device_status",
    authoritativeSnapshot: false,
    startedAtMs
  };
}

function inventoryEvidence(startedAtMs = Date.now()): CommandResyncEvidence {
  return {
    source: "advanced_inventory",
    authoritativeSnapshot: true,
    startedAtMs
  };
}

function refreshCommand(clientRequestId: string) {
  return {
    targetType: "device",
    targetId: "dev_001",
    command: "refresh",
    arguments: [],
    clientRequestId
  };
}

function deviceCommand(
  commandName: string,
  clientRequestId: string,
  overrides: { attribute: string; arguments: unknown[]; controlId?: string; controlLabel?: string; capability?: string }
) {
  return {
    targetType: "device",
    targetId: "dev_001",
    component: "main",
    capability: overrides.capability ?? "identifier_switch",
    command: commandName,
    arguments: overrides.arguments,
    attribute: overrides.attribute,
    ...(overrides.controlId ? { controlId: overrides.controlId } : {}),
    ...(overrides.controlLabel ? { controlLabel: overrides.controlLabel } : {}),
    clientRequestId
  };
}

describe("Light scalar catalog commands", () => {
  const scalars = [
    ["level", "setLevel", 60, 0, 100],
    ["colorTemperature", "setColorTemperature", 3000, 2000, 6500],
    ["hue", "setHue", 50, 0, 100],
    ["saturation", "setSaturation", 70, 0, 100]
  ] as const;

  function fixture(attribute: string, command: string, value: number, minimum: number, maximum: number) {
    const store = readyDeviceStore(false);
    const component = "identifier_light_component";
    const capability = `identifier_light_${attribute.toLowerCase()}`;
    store.observe(received(deviceEventFrame(value, "2026-09-07T00:00:00Z", attribute,
      "dev_001", capability, undefined, component)));
    observeAdvancedCatalog(store, [advancedCommand(capability, command, {
      component,
      arguments: [
        { name: "value", required: true, sensitive: false,
          schema: { type: "integer", minimum, maximum } },
        { name: "rate", required: false, sensitive: false,
          schema: { type: "integer", minimum: 0, maximum: 100 } }
      ]
    })]);
    return { store, component, capability,
      request: { targetType: "device", targetId: "dev_001", component, capability, attribute,
        command, arguments: [value], requireAdvanced: true, confirm: true, clientRequestId: "request_light_scalar" }
    };
  }

  test.each(scalars)("confirms exact %s without a Web detail slider", async (attribute, command, value, minimum, maximum) => {
    const f = fixture(attribute, command, minimum, minimum, maximum);
    const executeDeviceAction = vi.fn(async (input: DeviceActionExecutionInput) => {
      f.store.observe(received(deviceEventFrame(value, "2026-09-07T00:00:01Z", attribute,
        input.deviceId, input.capability, undefined, input.component)));
      return { state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now() };
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30, resync: vi.fn(async () => undefined) });
    const result = await service.execute({ ...f.request, arguments: [value] });
    expect(result).toMatchObject({ status: "confirmed", confirmation: "device_event", transport: "advanced" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      component: f.component, capability: f.capability, attribute, command, arguments: [value], requireAdvanced: true
    }));
    f.store.close();
  });

  test.each(scalars.slice(1))("dispatches an unchanged %s to switch color mode, then verifies fresh evidence", async (attribute, command, value, minimum, maximum) => {
    const f = fixture(attribute, command, value, minimum, maximum);
    const executeDeviceAction = vi.fn(async () => {
      f.store.observe(received(deviceEventFrame(value, "2026-09-07T00:00:01Z", attribute,
        "dev_001", f.capability, undefined, f.component)));
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30, resync: vi.fn(async () => undefined) });
    expect((await service.execute(f.request)).status).toBe("confirmed");
    expect(executeDeviceAction).toHaveBeenCalledOnce();
    f.store.close();
  });

  test("preserves the unchanged brightness no-op after fresh target verification", async () => {
    const f = fixture("level", "setLevel", 60, 0, 100);
    const executeDeviceAction = vi.fn(async () => undefined);
    const resync = vi.fn(async () => ({ source: "advanced_device_status" as const,
      deviceId: "dev_001", locationId: "loc_001", authoritativeSnapshot: false,
      startedAtMs: Date.now(), observedStates: f.store.commandStates("dev_001", "loc_001") }));
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30, resync });
    expect((await service.execute(f.request)).status).toBe("already_confirmed");
    expect(resync).toHaveBeenCalledOnce();
    expect(executeDeviceAction).not.toHaveBeenCalled();
    f.store.close();
  });

  test.each(["receipt_only", "sibling_component", "sibling_capability"])("%s cannot confirm a color change", async (scenario) => {
    const f = fixture("hue", "setHue", 10, 0, 100);
    const executeDeviceAction = vi.fn(async () => {
      if (scenario !== "receipt_only") {
        f.store.observe(received(deviceEventFrame(50, "2026-09-07T00:00:01Z", "hue", "dev_001",
          scenario === "sibling_capability" ? "identifier_other_color" : f.capability,
          undefined, scenario === "sibling_component" ? "identifier_other_component" : f.component)));
      }
      return { state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now() };
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 20, resync: vi.fn(async () => undefined) });
    await expect(service.execute({ ...f.request, arguments: [50] })).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(executeDeviceAction).toHaveBeenCalledOnce();
    expect(f.store.snapshot().devices[0]?.states.find((s) => s.component === f.component && s.capability === f.capability && s.attribute === "hue")?.value).toBe(10);
    f.store.close();
  });


  test.each(scalars)("rechecks delayed %s state after the first stale GET without resending", async (attribute, command, value, minimum, maximum) => {
    vi.useFakeTimers(); const f = fixture(attribute, command, minimum, minimum, maximum);
    const start = Date.now(); const times: number[] = [];
    const executeDeviceAction = vi.fn(async () => ({ state: "ACCEPTED" as const,
      transport: "advanced" as const, sentAtMs: start, acceptedAtMs: start }));
    const resync = vi.fn(async () => {
      times.push(Date.now() - start);
      if (Date.now() - start >= 8_000) f.store.observeAdvancedDeviceSnapshot({ items: [{
        deviceId: "dev_001", locationId: "loc_001", status: { components: { [f.component]: {
          [f.capability]: { [attribute]: { value, timestamp: new Date().toISOString() } }
        } } }
      }] }, { source: "COMMAND_STATUS_RECHECK" });
      return undefined;
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30_000, resyncAfterMs: 1_000, resync });
    try {
      const result = service.execute({ ...f.request, arguments: [value] });
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(result).resolves.toMatchObject({ status: "confirmed", confirmation: "inventory_snapshot" });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(times).toEqual([1_000, 2_000, 4_000, 7_000, 10_000]);
      expect(executeDeviceAction).toHaveBeenCalledOnce();
    } finally { f.store.close(); vi.useRealTimers(); }
  });

  function response(f: ReturnType<typeof fixture>, value: number, startedAtMs = Date.now()): CommandResyncEvidence {
    const observedStates = f.store.observeCommandDeviceStatus({ items: [{ deviceId: "dev_001", locationId: "loc_001",
      status: { components: { [f.component]: { [f.capability]: { [f.request.attribute]: {
        value, timestamp: "2026-09-07T00:00:00Z"
      } } } } }
    }] }, "dev_001", "loc_001");
    return { source: "advanced_device_status", deviceId: "dev_001", locationId: "loc_001",
      authoritativeSnapshot: false, startedAtMs, observedStates };
  }

  test.each(scalars.slice(1))("confirms unchanged %s from a fresh exact GET without inventing an SSE event", async (attribute, command, value, minimum, maximum) => {
    vi.useFakeTimers(); const f = fixture(attribute, command, value, minimum, maximum);
    const before = f.store.snapshot(); const events = vi.fn(); f.store.subscribe(events);
    const executeDeviceAction = vi.fn(async () => ({ state: "ACCEPTED" as const,
      transport: "advanced" as const, sentAtMs: Date.now(), acceptedAtMs: Date.now() }));
    const resync = vi.fn(async () => response(f, value));
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30_000, resyncAfterMs: 1_000, resync });
    try {
      const result = service.execute(f.request);
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(result).resolves.toMatchObject({ status: "confirmed", confirmation: "inventory_snapshot",
        sequence: before.sequence, lifecycle: "CONFIRMED_BY_STATUS" });
      expect(events).not.toHaveBeenCalled();
      expect(f.store.snapshot()).toEqual(before);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resync).toHaveBeenCalledOnce(); expect(executeDeviceAction).toHaveBeenCalledOnce();
    } finally { f.store.close(); vi.useRealTimers(); }
  });

  test.each(["wrong_device", "wrong_location", "missing_attribute", "wrong_component", "wrong_capability",
    "wrong_value", "duplicate_attribute", "old_read", "metadata_only", "unrelated_inventory", "invalid_start"])("rejects %s as proof for unchanged hue", async (scenario) => {
    vi.useFakeTimers(); const f = fixture("hue", "setHue", 50, 0, 100); const start = Date.now();
    const executeDeviceAction = vi.fn(async () => undefined);
    const resync = vi.fn(async (): Promise<CommandResyncEvidence> => {
      const evidence = response(f, 50);
      if (scenario === "wrong_device") evidence.deviceId = "dev_002";
      if (scenario === "wrong_location") evidence.locationId = "loc_002";
      if (scenario === "old_read") evidence.startedAtMs = start - 1;
      if (scenario === "invalid_start") evidence.startedAtMs = NaN;
      if (scenario === "metadata_only") evidence.source = "advanced_inventory";
      if (scenario === "missing_attribute") evidence.observedStates = [];
      if (scenario === "wrong_value") evidence.observedStates = evidence.observedStates!.map((s) => ({...s, value: 51}));
      if (scenario === "wrong_component") evidence.observedStates = evidence.observedStates!.map((s) => ({...s, component: "identifier_other"}));
      if (scenario === "wrong_capability") evidence.observedStates = evidence.observedStates!.map((s) => ({...s, capability: "identifier_other"}));
      if (scenario === "duplicate_attribute") evidence.observedStates = [...evidence.observedStates!, ...evidence.observedStates!];
      if (scenario === "unrelated_inventory") {
        f.store.observeAdvancedInventorySnapshot({locations: [{locationId: "loc_002", name: String(Date.now())}], devices: [], rooms: []});
        evidence.observedStates = [];
      }
      return evidence;
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30_000, resyncAfterMs: 1_000, resync });
    try {
      const rejected = expect(service.execute(f.request)).rejects.toMatchObject({code: "command_confirmation_timeout"});
      await vi.advanceTimersByTimeAsync(30_001); await rejected;
      expect(resync).toHaveBeenCalledTimes(8); expect(executeDeviceAction).toHaveBeenCalledOnce();
    } finally { f.store.close(); vi.useRealTimers(); }
  });

  test("never confirms or overwrites newer contradictory push from an old status response", async () => {
    vi.useFakeTimers(); const f = fixture("hue", "setHue", 50, 0, 100);
    const resync = vi.fn(async () => {
      const evidence = response(f, 50);
      f.store.observe(received(deviceEventFrame(60, "2026-09-07T00:00:02Z", "hue", "dev_001", f.capability, undefined, f.component)));
      return evidence;
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: {executeDeviceAction: vi.fn(async () => undefined)}, timeoutMs: 3_000, resyncAfterMs: 100, resync });
    try {
      const failed = expect(service.execute(f.request)).rejects.toMatchObject({code: "command_confirmation_timeout"});
      await vi.advanceTimersByTimeAsync(3_001); await failed;
      expect(f.store.snapshot().devices[0]!.states.find((s) => s.attribute === "hue")!.value).toBe(60);
    } finally { f.store.close(); vi.useRealTimers(); }
  });

  test("slow status reads do not overlap; a hung final read cannot hold the command open", async () => {
    vi.useFakeTimers(); const f = fixture("hue", "setHue", 50, 0, 100);
    let active = 0, peak = 0, reads = 0;
    const resync = vi.fn(async () => {
      reads++; peak = Math.max(peak, ++active);
      if (reads > 1) return await new Promise<undefined>(() => {});
      await new Promise((resolve) => setTimeout(resolve, 8_000)); active--; return undefined;
    });
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: {executeDeviceAction: vi.fn(async () => undefined)}, timeoutMs: 30_000, resyncAfterMs: 1_000, resync });
    try {
      const failed = expect(service.execute(f.request)).rejects.toMatchObject({code: "command_confirmation_timeout"});
      await vi.advanceTimersByTimeAsync(30_001); await failed; expect(peak).toBe(1);
      const count = reads; await vi.advanceTimersByTimeAsync(120_000); expect(reads).toBe(count);
    } finally { f.store.close(); vi.useRealTimers(); }
  });

  test("queued device requests expire without being dispatched after the first timeout", async () => {
    vi.useFakeTimers(); const store = readyDeviceStore();
    const executeDeviceAction = vi.fn(async () => undefined);
    const service = new SafeCommandService({devices: store, status: connectedStatus(), executor: {executeDeviceAction},
      timeoutMs: 30_000, resyncAfterMs: 1_000, resync: vi.fn(async () => undefined)});
    try {
      const first = expect(service.execute(command("on", "request_first_queue"))).rejects.toMatchObject({code: "command_confirmation_timeout"});
      await vi.advanceTimersByTimeAsync(1);
      const second = expect(service.execute(command("on", "request_second_queue"))).rejects.toMatchObject({code: "command_queue_timeout"});
      await vi.advanceTimersByTimeAsync(10_001); await second;
      expect(executeDeviceAction).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_001); await first;
      expect(executeDeviceAction).toHaveBeenCalledOnce();
    } finally { store.close(); vi.useRealTimers(); }
  });

  test.each(scalars)("continues from delayed power confirmation to %s without replaying either command", async (attribute, setter, desired, minimum, maximum) => {
    vi.useFakeTimers();
    const store = readyDeviceStore();
    const capability = `identifier_plan_${attribute.toLowerCase()}`;
    let power = "off", scalar: number = minimum;
    let nextPower = power, nextScalar = scalar;
    let visibleAfter = Infinity;
    let stamp = new Date(Date.now() - 10_000).toISOString();
    const body = () => ({ items: [{ deviceId: "dev_001", locationId: "loc_001", status: {
      components: { main: {
        identifier_switch: { switch: { value: power, timestamp: stamp } },
        [capability]: { [attribute]: { value: scalar, timestamp: stamp } }
      } }
    } }] });
    store.observeAdvancedDeviceSnapshot(body());
    observeAdvancedCatalog(store, [advancedCommand(capability, setter, {
      component: "main", arguments: [{ name: "value", required: true, sensitive: false,
        schema: { type: "integer", minimum, maximum } }]
    })]);
    const executeDeviceAction = vi.fn(async (input: DeviceActionExecutionInput) => {
      if (input.command === "on") nextPower = "on";
      else if (input.command === setter) nextScalar = input.arguments[0] as number;
      else throw new Error("unexpected_command");
      visibleAfter = Date.now() + 1_500;
      return { state: "ACCEPTED" as const, transport: "advanced" as const,
        sentAtMs: Date.now(), acceptedAtMs: Date.now() };
    });
    const resync = vi.fn(async (): Promise<CommandResyncEvidence> => {
      if (Date.now() >= visibleAfter) {
        power = nextPower; scalar = nextScalar; stamp = new Date().toISOString();
      }
      const observedStates = store.observeCommandDeviceStatus(body(), "dev_001", "loc_001");
      return { source: "advanced_device_status", deviceId: "dev_001", locationId: "loc_001",
        authoritativeSnapshot: false, startedAtMs: Date.now(), observedStates };
    });
    const service = new SafeCommandService({ devices: store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 30_000, resyncAfterMs: 1_000, resync });
    try {
      const plan = (async () => {
        const first = await service.execute(command("on", "request_plan_power"));
        const second = await service.execute({ targetType: "device", targetId: "dev_001",
          component: "main", capability, attribute, command: setter, arguments: [desired],
          requireAdvanced: true, confirm: true, clientRequestId: "request_plan_scalar" });
        return [first.status, second.status];
      })();
      const completed = expect(plan).resolves.toEqual(["confirmed", "confirmed"]);
      await vi.advanceTimersByTimeAsync(4_001); await completed;
      expect(executeDeviceAction.mock.calls.map(([input]) => input.command)).toEqual(["on", setter]);
      expect(power).toBe("on"); expect(scalar).toBe(desired);
      expect(resync).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resync).toHaveBeenCalledTimes(4);
    } finally { store.close(); vi.useRealTimers(); }
  });

  test.each(scalars)("rejects %s outside the current catalog range before sending", async (attribute, command, value, minimum, maximum) => {
    const f = fixture(attribute, command, value, minimum, maximum);
    const executeDeviceAction = vi.fn(async () => undefined);
    const service = new SafeCommandService({ devices: f.store, status: connectedStatus(),
      executor: { executeDeviceAction }, timeoutMs: 20, resync: vi.fn(async () => undefined) });
    await expect(service.execute({ ...f.request, arguments: [maximum + 1] })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    f.store.close();
  });
});

function observeAdvancedCatalog(
  store: DeviceStore,
  commands: Parameters<DeviceStore["observeAdvancedCommandCatalog"]>[1]
): void {
  store.observeAdvancedCommandCatalog("dev_001", commands, []);
}

function advancedCommand(
  capability: string,
  commandName: string,
  overrides: Partial<Parameters<DeviceStore["observeAdvancedCommandCatalog"]>[1][number]> = {}
): Parameters<DeviceStore["observeAdvancedCommandCatalog"]>[1][number] {
  return {
    component: "main",
    capability,
    capabilityVersion: 1,
    command: commandName,
    arguments: [],
    transport: "advanced",
    confirmation: "state",
    label: commandName,
    labelSource: "capability",
    ...overrides
  };
}

function connectedStatus(): RuntimeStatusStore {
  const now = Date.now();
  return new RuntimeStatusStore({
    now: () => now,
    initial: {
      state: "CONNECTED",
      chromiumRunning: true,
      keeperPresent: true,
      authenticated: true,
      pushConnected: true,
      parserHealthy: true,
      initialSnapshotComplete: true,
      dbAvailable: true,
      heartbeatAtMs: now,
      initialSnapshotCompletedAtMs: now,
      lastSnapshotAtMs: now,
      lastParserSuccessAtMs: now,
      lastPushAtMs: now
    }
  });
}

function multiSwitchFixture(
  components: string[],
  options: { includeVersions?: boolean; deviceType?: string } = {}
) {
  const store = readyDeviceStore();
  store.observe(sent('4291["find","api/device/status",{}]'));
  store.observe(
    received(
      '4391[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"identifier_main","capabilityId":"identifier_switch","attributeName":"switch","value":"off","unit":null,"timestamp":"2026-08-25T00:00:00Z"}]]'
    )
  );
  observeDeviceDetails(store, [
    detailSwatch("TOGGLE", "toggle", {
      swatchId: "identifier_toggle_aggregate",
      label: "Aggregate power",
      componentId: "identifier_main",
      commands: ["on", "off"]
    })
  ]);
  let observedAtMs = Date.parse("2026-09-01T00:00:00.000Z");
  const setSwitchStates = (
    values: "on" | "off" | Readonly<Record<string, "on" | "off">>,
    source: BridgeStateSource = "COMMAND_STATUS_RECHECK"
  ) => {
    observedAtMs += 1_000;
    store.observeAdvancedDeviceSnapshot(
      {
        items: [
          {
            deviceId: "dev_001",
            locationId: "loc_001",
            deviceTypeName: options.deviceType ?? "switch",
            components: components.map((component) => ({
              id: `identifier_${component}`,
              label: component === "main" ? "Main" : component,
              capabilities: [
                {
                  id: "identifier_switch",
                  ...(options.includeVersions === false ? {} : { version: 1 }),
                  status: {
                    switch: {
                      value: typeof values === "string" ? values : values[component],
                      timestamp: new Date(observedAtMs).toISOString()
                    }
                  }
                }
              ]
            }))
          }
        ]
      },
      { source }
    );
  };
  setSwitchStates("on", "ADVANCED_SNAPSHOT");
  const executeDeviceAction = vi.fn(async (
    _input: DeviceActionExecutionInput
  ): Promise<Awaited<ReturnType<NonNullable<SafeCommandExecutor["executeDeviceAction"]>>>> => {
    store.observe(
      received(
        deviceEventFrame(
          "off",
          "2026-09-01T01:00:00.000Z",
          "switch",
          "dev_001",
          "identifier_switch",
          undefined,
          "identifier_main"
        )
      )
    );
    return undefined;
  });
  const executeComponentTransaction = vi.fn(async (input: ComponentTransactionExecutionInput) =>
    advancedReceipts(input.actions.length)
  );
  const resync = vi.fn(async (_request?: { deviceId?: string }): Promise<CommandResyncEvidence> => ({
    source: "advanced_device_status",
    authoritativeSnapshot: false,
    startedAtMs: Date.now()
  }));
  const service = new SafeCommandService({
    devices: store,
    status: connectedStatus(),
    executor: { executeDeviceAction, executeComponentTransaction },
    timeoutMs: 20,
    resyncAfterMs: 0,
    resync
  });
  return {
    service,
    store,
    setSwitchStates,
    resync,
    executeDeviceAction,
    executeComponentTransaction
  };
}

function configureChildMappedSwitch(
  store: DeviceStore,
  options: {
    ambiguous?: boolean;
    dangerousChildId?: string;
    invalidChildTimestampId?: string;
    invalidParentTimestamp?: boolean;
    missingVersionChildId?: string;
    offlineChildId?: string;
    scoredAmbiguous?: boolean;
  } = {}
) {
  const mappings = [
    { role: "switch2", childId: "dev_145", offsetMs: 2_000 },
    { role: "switch3", childId: "dev_116", offsetMs: 4_000 },
    { role: "switch4", childId: "dev_117", offsetMs: 6_000 }
  ] as const;
  let generation = 0;
  const parentRow = (value: "on" | "off", base: number) => ({
    deviceId: "dev_001",
    locationId: "loc_001",
    deviceTypeName: "switch",
    childDevices: mappings.map(({ childId }) => ({ deviceId: childId })),
    components: [
      {
        id: "identifier_main",
        label: "Main",
        capabilities: [
          {
            id: "identifier_switch",
            version: 1,
            status: {
              switch: { value, timestamp: new Date(base + 6_500).toISOString() }
            }
          }
        ]
      },
      ...mappings.map(({ role, offsetMs }) => ({
        id: `identifier_${role}`,
        label: role,
        capabilities: [
          {
            id: "identifier_switch",
            version: 1,
            status: {
              switch: {
                value,
                timestamp:
                  options.invalidParentTimestamp && role === "switch2"
                    ? "not-a-timestamp"
                    : new Date(
                        base + (options.ambiguous ? 3_000 : offsetMs)
                      ).toISOString()
              }
            }
          }
        ]
      }))
    ]
  });
  const childRow = (
    mapping: (typeof mappings)[number],
    value: "on" | "off",
    base: number
  ) => ({
    deviceId: mapping.childId,
    locationId: "loc_001",
    deviceTypeName:
      options.dangerousChildId === mapping.childId ? "door lock" : "switch",
    parentDeviceId: "dev_001",
    ...(options.offlineChildId === mapping.childId
      ? {
          healthState: {
            state: "OFFLINE",
            lastUpdatedDate: new Date(base + 10_000).toISOString()
          }
        }
      : {}),
    components: [
      {
        id: "identifier_main",
        label: "Main",
        capabilities: [
          {
            id: "identifier_switch",
            ...(options.missingVersionChildId === mapping.childId ? {} : { version: 1 }),
            status: {
              switch: {
                value,
                timestamp:
                  options.invalidChildTimestampId === mapping.childId
                    ? "not-a-timestamp"
                    : new Date(
                        base +
                          (options.ambiguous
                            ? 3_100
                            : options.scoredAmbiguous && mapping.childId === "dev_116"
                              ? 2_800
                              : mapping.offsetMs + 100)
                      ).toISOString()
              }
            }
          }
        ]
      }
    ]
  });
  const nextBase = () => {
    generation += 1;
    return Date.parse("2026-09-01T02:00:00.000Z") + generation * 60_000;
  };
  const observe = (items: unknown[], source: BridgeStateSource) =>
    store.observeAdvancedDeviceSnapshot({ items }, { source });
  const setStates = (
    value: "on" | "off",
    source: BridgeStateSource = "COMMAND_STATUS_RECHECK"
  ) => {
    const base = nextBase();
    observe([parentRow(value, base), ...mappings.map((item) => childRow(item, value, base))], source);
  };
  const setParentStates = (
    value: "on" | "off",
    source: BridgeStateSource = "COMMAND_STATUS_RECHECK"
  ) => observe([parentRow(value, nextBase())], source);
  const setChildState = (
    childId: string,
    value: "on" | "off",
    source: BridgeStateSource = "COMMAND_STATUS_RECHECK"
  ) => {
    const mapping = mappings.find((item) => item.childId === childId);
    if (!mapping) throw new Error("unknown_child_fixture");
    observe([childRow(mapping, value, nextBase())], source);
  };
  setStates("on", "ADVANCED_SNAPSHOT");
  for (const [index, { childId }] of mappings.entries()) {
    const ack = 4700 + index;
    store.observe(sent(`42${ack}["find","api/device/status",{}]`));
    store.observe(
      received(
        `43${ack}[null,[${JSON.stringify({
          deviceId: childId,
          locationId: "loc_001",
          actions: [
            {
              deviceId: childId,
              locationId: "loc_001",
              componentId: "identifier_main",
              capabilityId: "identifier_switch",
              attributeName: "switch",
              value: "off",
              command: "on"
            },
            {
              deviceId: childId,
              locationId: "loc_001",
              componentId: "identifier_main",
              capabilityId: "identifier_switch",
              attributeName: "switch",
              value: "on",
              command: "off"
            }
          ]
        })}]]`
      )
    );
  }
  return { setStates, setParentStates, setChildState };
}

function readyDeviceStore(
  withToggle = true,
  normalizeStateToken?: (value: string) => string
): DeviceStore {
  const store = new DeviceStore({ ...(normalizeStateToken ? { normalizeStateToken } : {}) });
  store.observe(sent('421["find","api/device",{}]'));
  store.observe(
    received(
      '431[null,[{"basic":{"deviceId":"dev_001","locationId":"loc_001","deviceName":"Safe plug","deviceTypeData":{"type":"NONE"}}}]]'
    )
  );
  store.observe(sent('422["find","api/device/status",{}]'));
  store.observe(
    received(
      '432[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"switch","value":"off","unit":null,"timestamp":"2026-08-25T00:00:00Z"}]]'
    )
  );
  store.observe(sent('423["find","api/device/status",{}]'));
  store.observe(
    received(
      '433[null,[{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"detectionFrequency","value":30,"unit":null,"timestamp":"2026-08-25T00:00:00Z"},{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"volume","value":10,"unit":null,"timestamp":"2026-08-25T00:00:00Z"},{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"mute","value":"unmuted","unit":null,"timestamp":"2026-08-25T00:00:00Z"},{"deviceId":"dev_001","locationId":"loc_001","componentId":"main","capabilityId":"identifier_switch","attributeName":"fanMode","value":"normal","unit":null,"timestamp":"2026-08-25T00:00:00Z"}]]'
    )
  );
  if (withToggle) {
    observeDeviceDetails(store, [
      detailSwatch("TOGGLE", "toggle", {
        swatchId: "identifier_toggle_power",
        label: "Power",
        commands: ["on", "off"]
      })
    ]);
  }
  return store;
}

function observeRefreshControl(store: DeviceStore): void {
  observeDeviceDetails(store, [
    detailSwatch("BUTTON", "button", {
      swatchId: "identifier_refresh",
      label: "Refresh",
      attributeName: "refresh",
      command: "refresh",
      commands: ["refresh"]
    })
  ]);
}

function observeDeviceDetails(store: DeviceStore, rows: Record<string, unknown>[]): void {
  store.observe(sent('424["get","api/device","identifier_rawdevice",{}]'));
  store.observe(received(`434${JSON.stringify([null, { data: rows }])}`));
}

function detailSwatch(
  type: string,
  key: string,
  overrides: Record<string, unknown>
): Record<string, unknown> {
  return {
    type,
    [key]: {
      deviceId: "dev_001",
      locationId: "loc_001",
      componentId: "main",
      capabilityId: "identifier_switch",
      attributeName: "switch",
      label: "Control",
      ...overrides
    }
  };
}

function deviceEventFrame(
  value: unknown,
  eventTime: string,
  attribute = "switch",
  deviceId = "dev_001",
  capability = "identifier_switch",
  commandId?: string,
  component = "main"
): string {
  return `42${JSON.stringify([
    "api/subscription DEVICE_EVENT",
    {
      data: {
        event_type: "DEVICE_EVENT",
        event_time: eventTime,
        device_event: {
          device_id: deviceId,
          location_id: "loc_001",
          component,
          capability,
          attribute,
          value,
          unit: null,
          ...(commandId ? { command_id: commandId } : {})
        }
      }
    }
  ])}`;
}

function observeSceneSnapshot(store: DeviceStore, actions?: unknown[]): void {
  store.observe(sent('422["find","api/scene",{}]'));
  store.observe(
    received(
      `432[null,[${JSON.stringify({
        sceneId: "identifier_scene001",
        locationId: "loc_001",
        name: "Movie",
        updatedAt: "2026-08-25T00:00:00Z",
        ...(actions ? { actions } : {})
      })}]]`
    )
  );
}

function observeLocationSnapshot(store: DeviceStore, armState: string, updatedAt: string): void {
  store.observe(sent('4225["find","api/location",{}]'));
  store.observe(
    received(
      `4325[null,[{"locationId":"loc_001","name":"Home","armState":${JSON.stringify(armState)},"updatedAt":${JSON.stringify(updatedAt)}}]]`
    )
  );
}

function securityEventFrame(armState: string, eventTime: string): string {
  return `42${JSON.stringify([
    "api/subscription SECURITY_ARM_STATE_EVENT",
    {
      data: {
        location_id: "loc_001",
        arm_state: armState,
        event_time: eventTime
      }
    }
  ])}`;
}

function sent(text: string): SanitizedCaptureRecord {
  return capture("sent", text);
}

function received(text: string): SanitizedCaptureRecord {
  return capture("received", text);
}

function capture(direction: "sent" | "received", text: string): SanitizedCaptureRecord {
  return {
    __sanitized: true,
    source: "playwright-websocket-frame",
    receivedAt: new Date().toISOString(),
    payload: { direction, frame: { payload: text, truncated: false } },
    payloadHash: `${direction}:${text}`
  };
}

describe("connected vehicle commands", () => {
  const hvacSchema = {
    type: "object", additionalProperties: false, required: [],
    properties: {
      ignitionDuration: { type: "integer", minimum: 0, maximum: 100 },
      temperature: { type: "object", additionalProperties: false, required: ["value", "unit"], properties: {
        value: { type: "number", minimum: -460, maximum: 10000 }, unit: { type: "string", enum: ["F", "C"] } } },
      defog: { type: "string", enum: ["on", "off"] }
    }
  } as import("../../src/advanced/types.js").AdvancedCapabilitySchema;

  function vehicleService(store: DeviceStore) {
    const executeDeviceAction = vi.fn(async () => ({
      state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now()
    }));
    const resync = vi.fn(async () => undefined);
    return { executeDeviceAction, resync, service: new SafeCommandService({
      devices: store, status: connectedStatus(), executor: { executeDeviceAction }, timeoutMs: 20, resync
    }) };
  }

  test("dispatches startEngine once as receipt-only, bounded by the 60 s timeout", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_engine", "startEngine", {
      capabilityRole: "vehicleengine", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction, resync } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_engine", command: "startEngine", arguments: [],
      clientRequestId: "request_vehicle_start", requireAdvanced: true, timeout: 60
    })).resolves.toMatchObject({ status: "accepted_unconfirmed", confirmation: "accepted_receipt" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: "startEngine", arguments: [], requireAdvanced: true, timeoutMs: 60_000
    }));
    expect(resync).not.toHaveBeenCalled();
    store.close();
  });

  test("accepts the HVAC remote object for the vehicle on command", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_hvac", "on", {
      capabilityRole: "vehiclehvacremoteswitch", confirmation: "accepted_receipt",
      arguments: [{ name: "hvacRemote", required: true, sensitive: false, schema: hvacSchema }]
    })]);
    const { service, executeDeviceAction } = vehicleService(store);
    const hvac = { ignitionDuration: 10, temperature: { value: 22, unit: "C" }, defog: "off" };
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_hvac", command: "on", arguments: [hvac],
      clientRequestId: "request_vehicle_hvac", requireAdvanced: true, timeout: 60
    })).resolves.toMatchObject({ status: "accepted_unconfirmed" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: "on", arguments: [hvac], timeoutMs: 60_000
    }));
    store.close();
  });

  test.each([
    { ignitionDuration: 2.5 }, { temperature: { value: 22 } }, { defog: "auto" }, { seatHeat: "on" }
  ])("rejects HVAC remote %j before dispatch", async (hvac) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_hvac", "on", {
      capabilityRole: "vehiclehvacremoteswitch", confirmation: "accepted_receipt",
      arguments: [{ name: "hvacRemote", required: true, sensitive: false, schema: hvacSchema }]
    })]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_hvac", command: "on", arguments: [hvac],
      clientRequestId: "request_vehicle_hvac_invalid", requireAdvanced: true
    })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test("still rejects arguments on a plain switch on without requireAdvanced", async () => {
    const store = readyDeviceStore();
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001",
      command: "on", arguments: [{ defog: "on" }], clientRequestId: "request_plain_on_args"
    })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test.each(["lock", "unlock"])("dispatches a published vehicle door %s once as receipt-only within 60 s", async (command) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_c4a91e", command, {
      capabilityRole: "vehicledoorstate", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction, resync } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_c4a91e", command, arguments: [],
      clientRequestId: `request_vehicle_door_${command}`, requireAdvanced: true, timeout: 60
    })).resolves.toMatchObject({ status: "accepted_unconfirmed", confirmation: "accepted_receipt" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command, arguments: [], requireAdvanced: true, timeoutMs: 60_000
    }));
    expect(resync).not.toHaveBeenCalled();
    store.close();
  });

  test("rejects arguments on a vehicle door lock before dispatch", async () => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_c4a91e", "unlock", {
      capabilityRole: "vehicledoorstate", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_c4a91e", command: "unlock", arguments: ["all"],
      clientRequestId: "request_vehicle_door_args", requireAdvanced: true
    })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test.each(["lock", "unlock"])("still refuses a non-vehicle %s descriptor at dispatch", async (command) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_lock", command, { confirmation: "accepted_receipt" })]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_lock", command, arguments: [],
      clientRequestId: `request_generic_${command}`, requireAdvanced: true
    })).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test.each(["lock", "unlock"])("dispatches a published door lock %s once as receipt-only", async (command) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_9b3c4d", command, {
      capabilityRole: "lock", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction, resync } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_9b3c4d", command, arguments: [], confirm: false,
      clientRequestId: `request_door_lock_${command}`, requireAdvanced: true
    })).resolves.toMatchObject({ status: "accepted_unconfirmed", confirmation: "accepted_receipt" });
    expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command, capability: "identifier_9b3c4d", arguments: [], requireAdvanced: true
    }));
    expect(resync).not.toHaveBeenCalled();
    store.close();
  });

  test.each([
    ["an argument", "unlock", ["1234"], "invalid_arguments"],
    ["unlatch", "unlatch", [], "unsupported_command"]
  ] as Array<[string, string, string[], string]>)("refuses a door lock request with %s before dispatch", async (_name, command, args, code) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_9b3c4d", command, {
      capabilityRole: "lock", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_9b3c4d", command, arguments: args, confirm: false,
      clientRequestId: "request_door_lock_refused", requireAdvanced: true
    })).rejects.toMatchObject({ code });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test("an omitted vehicle door command stays blocked", async () => {
    const store = readyDeviceStore();
    store.observeAdvancedCommandCatalog("dev_001", [], [
      { component: "main", capability: "identifier_c4a91e", command: "unlock", reason: "dangerous_command" }
    ]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_c4a91e", command: "unlock", arguments: [],
      clientRequestId: "request_vehicle_door_omitted", requireAdvanced: true
    })).rejects.toMatchObject({ code: "unsupported_command" });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });

  test.each(["lock", "unlock"])("does not dispatch a vehicle door %s that the catalog never published", async (command) => {
    const store = readyDeviceStore();
    observeAdvancedCatalog(store, [advancedCommand("identifier_engine", "startEngine", {
      capabilityRole: "vehicleengine", confirmation: "accepted_receipt"
    })]);
    const { service, executeDeviceAction } = vehicleService(store);
    await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
      capability: "identifier_door", command, arguments: [],
      clientRequestId: `request_vehicle_${command}`, requireAdvanced: true
    })).rejects.toMatchObject({ code: expect.stringMatching(/unsupported_command|dangerous_command/u) });
    expect(executeDeviceAction).not.toHaveBeenCalled();
    store.close();
  });
});

describe("air conditioner catalog commands", () => {
  // Status shape of an IR air conditioner (IR_OCF) read from the Advanced web:
  // airConditionerMode / airConditionerFanMode / thermostatCoolingSetpoint on main.
  const acTimestamp = "2026-12-17T07:00:00.000Z";
  const acBody = () => ({ items: [{
    deviceId: "dev_001", locationId: "loc_001", label: "Living room AC", type: "IR_OCF",
    status: { components: { main: {
      identifier_ac_mode: {
        airConditionerMode: { value: "auto", timestamp: acTimestamp },
        supportedAcModes: { value: ["auto", "cool", "dry", "fanOnly", "heat"], timestamp: acTimestamp }
      },
      identifier_ac_fan: {
        fanMode: { value: "low", timestamp: acTimestamp },
        supportedAcFanModes: { value: ["low", "medium", "high"], timestamp: acTimestamp }
      },
      identifier_ac_cooling: {
        coolingSetpoint: { value: 26, unit: "C", timestamp: acTimestamp }
      }
    } } }
  }] });
  const stringArgument = (name: string) => [{ name, required: true, sensitive: false,
    schema: { type: "string" as const, maxLength: 255 } }];
  const acCatalog = () => [
    advancedCommand("identifier_ac_mode", "setAirConditionerMode", { arguments: stringArgument("mode") }),
    advancedCommand("identifier_ac_fan", "setFanMode", { arguments: stringArgument("fanMode") }),
    advancedCommand("identifier_ac_cooling", "setCoolingSetpoint", { arguments: [{ name: "setpoint",
      required: true, sensitive: false, schema: { type: "number" as const, minimum: -460, maximum: 10000 } }] })
  ];

  test.each([
    ["identifier_ac_mode", "airConditionerMode", "setAirConditionerMode", "fanOnly"],
    ["identifier_ac_mode", "airConditionerMode", "setAirConditionerMode", "cool"],
    ["identifier_ac_fan", "fanMode", "setFanMode", "high"],
    ["identifier_ac_cooling", "coolingSetpoint", "setCoolingSetpoint", 24]
  ] as Array<[string, string, string, string | number]>)(
    "confirms %s %s through the exact Advanced descriptor",
    async (capability, attribute, command, value) => {
      const store = readyDeviceStore();
      try {
        store.observeAdvancedDeviceSnapshot(acBody());
        observeAdvancedCatalog(store, acCatalog());
        const executeDeviceAction = vi.fn(async () => {
          store.observe(received(deviceEventFrame(value, "2026-12-17T07:01:00.000Z",
            attribute, "dev_001", capability)));
          return { state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now() };
        });
        const service = new SafeCommandService({ devices: store, status: connectedStatus(),
          executor: { executeDeviceAction }, timeoutMs: 200, resync: vi.fn(async () => undefined) });
        const result = await service.execute({ targetType: "device", targetId: "dev_001",
          component: "main", capability, attribute, command, arguments: [value],
          clientRequestId: `request_ac_${command}`, requireAdvanced: true, confirm: true });
        expect(result.status).toBe("confirmed");
        expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          deviceId: "dev_001", component: "main", capability, command, arguments: [value],
          requireAdvanced: true
        }));
      } finally {
        store.close();
      }
    }
  );

  test("treats a mode already in place as confirmed without dispatch", async () => {
    const store = readyDeviceStore();
    try {
      store.observeAdvancedDeviceSnapshot(acBody());
      observeAdvancedCatalog(store, acCatalog());
      const executeDeviceAction = vi.fn(async () => undefined);
      const service = new SafeCommandService({ devices: store, status: connectedStatus(),
        executor: { executeDeviceAction }, timeoutMs: 50, resync: vi.fn(async () => undefined) });
      const result = await service.execute({ targetType: "device", targetId: "dev_001",
        component: "main", capability: "identifier_ac_mode", attribute: "airConditionerMode",
        command: "setAirConditionerMode", arguments: ["auto"], clientRequestId: "request_ac_same",
        requireAdvanced: true, confirm: true });
      expect(result.status).toBe("already_confirmed");
      expect(executeDeviceAction).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});

describe("thermostat catalog commands", () => {
  // Heating-only thermostat (thermostatMode heat, supported off/heat).
  const timestamp = "2026-12-20T00:00:00.000Z";
  const thermostat = () => ({ items: [{
    deviceId: "dev_001", locationId: "loc_001", label: "Floor heating", type: "ZIGBEE",
    status: { components: { main: {
      identifier_thermostat_mode: {
        thermostatMode: { value: "heat", timestamp },
        supportedThermostatModes: { value: ["off", "heat"], timestamp }
      },
      identifier_heating: { heatingSetpoint: { value: 23, unit: "C", timestamp } }
    } } }
  }] });
  const catalog = () => [
    advancedCommand("identifier_thermostat_mode", "setThermostatMode", { arguments: [{ name: "mode",
      required: true, sensitive: false, schema: { type: "string" as const,
        enum: ["auto", "cool", "eco", "emergency heat", "heat", "off", "rush hour"] } }] }),
    advancedCommand("identifier_thermostat_mode", "off"),
    advancedCommand("identifier_heating", "setHeatingSetpoint", { arguments: [{ name: "setpoint",
      required: true, sensitive: false, schema: { type: "number" as const, minimum: -460, maximum: 10000 } }] })
  ];

  test.each([
    ["identifier_thermostat_mode", "thermostatMode", "setThermostatMode", "off"],
    ["identifier_heating", "heatingSetpoint", "setHeatingSetpoint", 24.5]
  ] as Array<[string, string, string, string | number]>)(
    "confirms %s %s through the exact Advanced descriptor",
    async (capability, attribute, command, value) => {
      const store = readyDeviceStore();
      try {
        store.observeAdvancedDeviceSnapshot(thermostat());
        observeAdvancedCatalog(store, catalog());
        const executeDeviceAction = vi.fn(async () => {
          store.observe(received(deviceEventFrame(value, "2026-12-20T00:01:00.000Z",
            attribute, "dev_001", capability)));
          return { state: "ACCEPTED" as const, transport: "advanced" as const, acceptedAtMs: Date.now() };
        });
        const service = new SafeCommandService({ devices: store, status: connectedStatus(),
          executor: { executeDeviceAction }, timeoutMs: 200, resync: vi.fn(async () => undefined) });
        const result = await service.execute({ targetType: "device", targetId: "dev_001",
          component: "main", capability, attribute, command, arguments: [value],
          clientRequestId: `request_thermostat_${command}`, requireAdvanced: true, confirm: true });
        expect(result.status).toBe("confirmed");
        expect(executeDeviceAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          deviceId: "dev_001", component: "main", capability, command, arguments: [value],
          requireAdvanced: true
        }));
      } finally {
        store.close();
      }
    }
  );

  test("rejects a mode outside the definition before dispatch", async () => {
    const store = readyDeviceStore();
    try {
      store.observeAdvancedDeviceSnapshot(thermostat());
      observeAdvancedCatalog(store, catalog());
      const executeDeviceAction = vi.fn(async () => undefined);
      const service = new SafeCommandService({ devices: store, status: connectedStatus(),
        executor: { executeDeviceAction }, timeoutMs: 50, resync: vi.fn(async () => undefined) });
      await expect(service.execute({ targetType: "device", targetId: "dev_001", component: "main",
        capability: "identifier_thermostat_mode", attribute: "thermostatMode", command: "setThermostatMode",
        arguments: ["boost"], clientRequestId: "request_thermostat_bad", requireAdvanced: true, confirm: true
      })).rejects.toMatchObject({ code: "invalid_arguments" });
      expect(executeDeviceAction).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});

describe("SafeCommandService location modes and rules", () => {
  const automation = () => ({
    setMode: vi.fn(async () => "confirmed" as const),
    setRuleEnabled: vi.fn(async () => "confirmed" as const),
    executeRule: vi.fn(async () => "accepted_unconfirmed" as const)
  });
  const service = (locationAutomation?: ReturnType<typeof automation>) => new SafeCommandService({
    devices: readyDeviceStore(), status: connectedStatus(), executor: {}, timeoutMs: 300,
    resync: async () => undefined,
    ...(locationAutomation ? { locationAutomation: locationAutomation as never } : {})
  });

  test("routes a mode change and confirms it by an Advanced read", async () => {
    const commands = automation();
    await expect(service(commands).execute({ targetType: "location", targetId: "loc_001", command: "setMode",
      arguments: ["identifier_mode_away"], clientRequestId: "mode_request_0001" })).resolves.toMatchObject({
      status: "confirmed", transport: "advanced", confirmation: "advanced_read", lifecycle: "CONFIRMED_BY_STATUS"
    });
    expect(commands.setMode).toHaveBeenCalledWith("loc_001", "identifier_mode_away");
  });

  test("routes rule enable, disable and run", async () => {
    const commands = automation();
    const target = service(commands);
    await target.execute({ targetType: "rule", targetId: "identifier_rule_1", command: "disable",
      arguments: [], clientRequestId: "rule_request_0001" });
    await expect(target.execute({ targetType: "rule", targetId: "identifier_rule_1", command: "execute",
      arguments: [], clientRequestId: "rule_request_0002" })).resolves.toMatchObject({
      status: "accepted_unconfirmed", confirmation: "accepted_receipt", transport: "advanced"
    });
    expect(commands.setRuleEnabled).toHaveBeenCalledWith("identifier_rule_1", false);
    expect(commands.executeRule).toHaveBeenCalledWith("identifier_rule_1");
  });

  test("rejects malformed mode and rule requests before any action", async () => {
    const commands = automation();
    const target = service(commands);
    await expect(target.execute({ targetType: "location", targetId: "loc_001", command: "setMode",
      arguments: ["Away"], clientRequestId: "mode_request_bad1" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(target.execute({ targetType: "rule", targetId: "identifier_rule_1", command: "delete",
      arguments: [], clientRequestId: "rule_request_bad1" })).rejects.toMatchObject({ code: "unsupported_command" });
    await expect(target.execute({ targetType: "rule", targetId: "dev_001", command: "execute",
      arguments: [], clientRequestId: "rule_request_bad2" })).rejects.toMatchObject({ code: "unsupported_command" });
    await expect(target.execute({ targetType: "rule", targetId: "identifier_rule_1", command: "execute",
      arguments: [1], clientRequestId: "rule_request_bad3" })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(commands.setMode).not.toHaveBeenCalled();
    expect(commands.executeRule).not.toHaveBeenCalled();
  });

  test("is unsupported when location automation is off and maps its errors", async () => {
    await expect(service().execute({ targetType: "rule", targetId: "identifier_rule_1", command: "execute",
      arguments: [], clientRequestId: "rule_request_off1" })).rejects.toMatchObject({ code: "unsupported_command" });
    const { LocationAutomationError } = await import("../../src/command/location-automation-command.js");
    const commands = automation();
    commands.setMode.mockRejectedValueOnce(new LocationAutomationError("command_confirmation_timeout") as never);
    await expect(service(commands).execute({ targetType: "location", targetId: "loc_001", command: "setMode",
      arguments: ["identifier_mode_away"], clientRequestId: "mode_request_err1" }))
      .rejects.toMatchObject({ code: "command_confirmation_timeout" });
  });
});

describe("SafeCommandService hub actions", () => {
  const hubStore = () => {
    const store = readyDeviceStore();
    vi.spyOn(store, "device").mockImplementation((id: string) => id === "dev_001"
      ? { id: "dev_001", advanced: { hub: { firmwareVersion: "1" } } } as never : undefined);
    return store;
  };
  const make = (hubActions?: { ping: () => Promise<void>; reboot: () => Promise<void> }) => new SafeCommandService({
    devices: hubStore(), status: connectedStatus(), executor: {}, timeoutMs: 300, resync: async () => undefined,
    ...(hubActions ? { hubActions } : {})
  });

  test("does not copy the whole inventory for a hub action", async () => {
    const devices = hubStore();
    const snapshot = vi.spyOn(devices, "snapshot");
    const service = new SafeCommandService({ devices, status: connectedStatus(), executor: {}, timeoutMs: 300,
      resync: async () => undefined, hubActions: { ping: async () => {}, reboot: async () => {} } });
    await service.execute({ targetType: "hub", targetId: "dev_001", command: "ping", arguments: [],
      clientRequestId: "hub_ping_00009" });
    expect(snapshot).not.toHaveBeenCalled();
  });

  test("ping is confirmed by its answer and reboot is only accepted", async () => {
    const actions = { ping: vi.fn(async () => {}), reboot: vi.fn(async () => {}) };
    const service = make(actions);
    await expect(service.execute({ targetType: "hub", targetId: "dev_001", command: "ping", arguments: [],
      clientRequestId: "hub_ping_00001" })).resolves.toMatchObject({ status: "confirmed", confirmation: "advanced_read" });
    await expect(service.execute({ targetType: "hub", targetId: "dev_001", command: "reboot", arguments: [],
      clientRequestId: "hub_reboot_0001" })).resolves.toMatchObject({ status: "accepted_unconfirmed" });
    expect(actions.reboot).toHaveBeenCalledOnce();
  });

  test("rejects non-hubs, unknown actions and failed pings", async () => {
    const actions = { ping: vi.fn(async () => { throw new Error("offline"); }), reboot: vi.fn(async () => {}) };
    const service = make(actions);
    await expect(service.execute({ targetType: "hub", targetId: "dev_002", command: "ping", arguments: [],
      clientRequestId: "hub_ping_00002" })).rejects.toMatchObject({ code: "device_not_found" });
    await expect(service.execute({ targetType: "hub", targetId: "dev_001", command: "factoryReset", arguments: [],
      clientRequestId: "hub_bad_000001" })).rejects.toMatchObject({ code: "unsupported_command" });
    await expect(service.execute({ targetType: "hub", targetId: "dev_001", command: "ping", arguments: [],
      clientRequestId: "hub_ping_00003" })).rejects.toMatchObject({ code: "command_execution_failed" });
    await expect(make().execute({ targetType: "hub", targetId: "dev_001", command: "reboot", arguments: [],
      clientRequestId: "hub_reboot_0002" })).rejects.toMatchObject({ code: "unsupported_command" });
    expect(actions.reboot).not.toHaveBeenCalled();
  });
});

describe("SafeCommandService device preferences", () => {
  test("routes one validated preference write and maps its errors", async () => {
    const set = vi.fn(async () => "confirmed" as const);
    const service = new SafeCommandService({ devices: readyDeviceStore(), status: connectedStatus(), executor: {},
      timeoutMs: 300, resync: async () => undefined, devicePreferences: { set } });
    await expect(service.execute({ targetType: "preference", targetId: "dev_001", command: "set",
      arguments: ["onOffReports", 600], clientRequestId: "pref_request_01" })).resolves.toMatchObject({
      status: "confirmed", confirmation: "advanced_read" });
    expect(set).toHaveBeenCalledWith("dev_001", "onOffReports", 600);
    await expect(service.execute({ targetType: "preference", targetId: "dev_001", command: "set",
      arguments: ["onOffReports", { nested: true }], clientRequestId: "pref_request_02" }))
      .rejects.toMatchObject({ code: "invalid_arguments" });
    set.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "invalid_arguments" }));
    await expect(service.execute({ targetType: "preference", targetId: "dev_001", command: "set",
      arguments: ["onOffReports", 1], clientRequestId: "pref_request_03" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(service.execute({ targetType: "preference", targetId: "dev_999", command: "set",
      arguments: ["onOffReports", 1], clientRequestId: "pref_request_04" })).rejects.toMatchObject({ code: "device_not_found" });
  });
});
