import { describe, expect, test, vi } from "vitest";

import { AdvancedSessionError, type AdvancedRequest } from "../../src/advanced/authenticated-session.js";
import { HubActions } from "../../src/advanced/hub-actions.js";
import { hubInfoFromAdvanced, storedHubInfo } from "../../src/state/hub-info.js";

describe("hub info", () => {
  const row = {
    hubEui: "D052A8FFFE000000",
    firmwareVersion: "000.057.00010",
    hubDrivers: [{ driverId: "x" }],
    hubData: {
      serialNumber: "SERIAL-NOT-FOR-HA", macAddress: "aa:bb:cc:dd:ee:ff", localIP: "[REDACTED]",
      wifiSsid: "home-wifi", zigbeeEui: "eui", zigbeeNodeID: "0000", zwaveHomeID: "home",
      hardwareType: "V3_HUB", zigbeeChannel: "20", zigbeeFirmware: "6.7.10", zwaveRegion: "KR",
      zwaveVersion: "7.15", zigbeeRadioEnabled: "true", zigbeeRadioFunctional: "true",
      zwaveRadioEnabled: true, zwaveRadioFunctional: false,
      zigbeeAvailability: "available", threadAvailability: "unsupported", matterAvailability: "available",
      hedgeTlsCertificate: "-----BEGIN CERTIFICATE-----"
    }
  };

  test("keeps only allowlisted facts", () => {
    const info = hubInfoFromAdvanced(row);
    expect(info).toEqual({
      firmwareVersion: "000.057.00010", hardwareType: "V3_HUB", zigbeeChannel: 20, zigbeeFirmware: "6.7.10",
      zwaveRegion: "KR", zwaveVersion: "7.15", zigbeeRadio: "ok", zwaveRadio: "failed",
      availability: { zigbee: "available", thread: "unsupported", matter: "available" }
    });
    const text = JSON.stringify(info);
    for (const secret of ["SERIAL", "aa:bb", "home-wifi", "CERTIFICATE", "D052"]) expect(text).not.toContain(secret);
    expect(hubInfoFromAdvanced(undefined)).toBeUndefined();
  });

  test("round-trips the stored shape and rejects a tampered one", () => {
    const info = hubInfoFromAdvanced(row);
    expect(storedHubInfo(JSON.parse(JSON.stringify(info)))).toEqual(info);
    expect(storedHubInfo({ zigbeeRadio: "maybe" })).toBeNull();
    expect(storedHubInfo({ zigbeeChannel: 99 })).toBeNull();
    expect(storedHubInfo(undefined)).toBeUndefined();
  });
});

describe("HubActions", () => {
  test("pings with GET and moves to the other prefix only on a missing route", async () => {
    const calls: AdvancedRequest[] = [];
    const request = vi.fn(async (input: AdvancedRequest): Promise<unknown> => {
      calls.push(input);
      if (calls.length === 1) throw new AdvancedSessionError("advanced_http_error", "hub_action", 404);
      return true;
    });
    await new HubActions({ request } as never).ping("hub-1");
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ["GET", "/advanced/cupcake-api/api/hubdevices/hub-1/util/ping"],
      ["GET", "/advanced/cupcake-api/clientv1/hubdevices/hub-1/util/ping"]
    ]);
  });

  test("starts a Z-Wave repair with one POST", async () => {
    const request = vi.fn(async (_input: AdvancedRequest): Promise<unknown> => true);
    await new HubActions({ request } as never).zwaveRepair("hub-1");
    expect(request.mock.calls.map((call) => [call[0].method, call[0].path])).toEqual([
      ["POST", "/advanced/cupcake-api/api/hubdevices/hub-1/zwave/repair/start"]]);
  });

  test("sends one reboot and does not retry other failures", async () => {
    const request = vi.fn(async (_input: AdvancedRequest): Promise<unknown> => {
      throw new AdvancedSessionError("advanced_http_error", "hub_action", 500);
    });
    await expect(new HubActions({ request } as never).reboot("hub-1")).rejects.toMatchObject({ status: 500 });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toMatchObject({
      method: "POST", path: "/advanced/cupcake-api/api/hubdevices/hub-1/util/reboot",
      body: { source: "SmartThings Web Bridge" }, allowEmptyResponse: true
    });
  });
});
