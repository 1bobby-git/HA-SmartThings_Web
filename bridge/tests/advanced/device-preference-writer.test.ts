import { describe, expect, test, vi } from "vitest";

import type { AdvancedRequest } from "../../src/advanced/authenticated-session.js";
import { DevicePreferenceWriter, validatePreferenceValue } from "../../src/advanced/device-preference-writer.js";
import type { DevicePreference } from "../../src/advanced/device-reads.js";

const definitions: DevicePreference[] = [
  { name: "onOffReports", type: "number", value: 300, range: "300..1200" },
  { name: "mode", type: "enum", value: "fast", options: { fast: "Fast", slow: "Slow" } },
  { name: "led", type: "boolean", value: true },
  { name: "secret", type: "password", value: "x" }
];

function session(values: Record<string, { preferenceType: string; value: unknown }>[]) {
  const calls: AdvancedRequest[] = [];
  let reads = 0;
  const request = vi.fn(async (input: AdvancedRequest, parse: (value: unknown) => unknown) => {
    calls.push(input);
    if (input.method === "GET") return parse({ values: values[Math.min(reads++, values.length - 1)] });
    return true;
  });
  return { session: { request } as never, calls };
}

describe("validatePreferenceValue", () => {
  test("follows the device's own definition", () => {
    expect(validatePreferenceValue(definitions[0]!, 600)).toBe(true);
    expect(validatePreferenceValue(definitions[0]!, 100)).toBe(false);
    expect(validatePreferenceValue(definitions[0]!, 600.5)).toBe(false);
    expect(validatePreferenceValue(definitions[1]!, "slow")).toBe(true);
    expect(validatePreferenceValue(definitions[1]!, "turbo")).toBe(false);
    expect(validatePreferenceValue(definitions[2]!, "true")).toBe(false);
  });
});

describe("DevicePreferenceWriter", () => {
  test("writes with the stored type and confirms by reading back", async () => {
    const { session: target, calls } = session([
      { onOffReports: { preferenceType: "integer", value: 300 } },
      { onOffReports: { preferenceType: "integer", value: 600 } }
    ]);
    const writer = new DevicePreferenceWriter(target, async () => definitions, async () => {});
    await expect(writer.set("raw-device", "onOffReports", 600)).resolves.toBe("confirmed");
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put).toMatchObject({ path: "/advanced/cupcake-api/api/devices/raw-device/preferences/onOffReports",
      body: { preferenceType: "integer", value: 600 }, apiVersion: "20170916", allowEmptyResponse: true });
    expect(calls.filter((call) => call.method === "GET").every((call) => call.apiVersion === "20170916")).toBe(true);
  });

  test("does not write an unchanged, invalid, unknown or secret preference", async () => {
    const { session: target, calls } = session([{ onOffReports: { preferenceType: "integer", value: 300 },
      secret: { preferenceType: "password", value: "x" } }]);
    const writer = new DevicePreferenceWriter(target, async () => definitions, async () => {});
    await expect(writer.set("raw", "onOffReports", 300)).resolves.toBe("already_confirmed");
    await expect(writer.set("raw", "onOffReports", 50)).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(writer.set("raw", "nothing", 1)).rejects.toMatchObject({ code: "device_not_found" });
    await expect(writer.set("raw", "secret", "y")).rejects.toMatchObject({ code: "unsupported_command" });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  test("reports a write the device did not take", async () => {
    const { session: target } = session([{ led: { preferenceType: "boolean", value: true } }]);
    const writer = new DevicePreferenceWriter(target, async () => definitions, async () => {});
    await expect(writer.set("raw", "led", false)).rejects.toMatchObject({ code: "command_confirmation_timeout" });
  });
});
