import { describe, expect, test } from "vitest";

import { parseHvacRemoteArgumentSchema, validHvacRemoteArgument } from "../../src/advanced/hvac-remote-argument.js";
import { parseColorArgumentSchema, validColorArgument } from "../../src/advanced/color-argument.js";
import type { AdvancedCapabilitySchema } from "../../src/advanced/types.js";

const schemaOf = (value: unknown) => value as AdvancedCapabilitySchema;

const raw = {
  title: "HvacRemoteMap",
  type: "object",
  additionalProperties: false,
  properties: {
    ignitionDuration: { title: "PositiveInteger", type: "integer", minimum: 0 },
    temperature: {
      title: "Temperature", type: "object", additionalProperties: false,
      properties: {
        value: { title: "TemperatureValue", type: "number", minimum: -460, maximum: 10000 },
        unit: { title: "TemperatureUnit", type: "string", enum: ["F", "C"] }
      },
      required: ["value", "unit"]
    },
    defog: { type: "string", enum: ["on", "off"] }
  }
};

describe("HvacRemoteMap argument contract", () => {
  test("parses the published schema and is idempotent", () => {
    const parsed = parseHvacRemoteArgumentSchema(raw)!;
    expect(parsed).toBeDefined();
    expect(parseHvacRemoteArgumentSchema(parsed)).toEqual(parsed);
    expect(JSON.stringify(parsed)).not.toMatch(/title/u);
  });

  test.each([{}, { defog: "on" }, { ignitionDuration: 2 }, { temperature: { value: 16, unit: "C" } },
    { ignitionDuration: 10, temperature: { value: 22.5, unit: "C" }, defog: "off" }])(
    "accepts %j", (value) => {
      expect(validHvacRemoteArgument(schemaOf(raw), value)).toBe(true);
    });

  test.each([null, [], "on", { extra: 1 }, { ignitionDuration: -1 }, { ignitionDuration: 2.5 },
    { ignitionDuration: "10" }, { temperature: { value: 22 } }, { temperature: { value: 22, unit: "C", extra: 1 } },
    { temperature: { value: "22", unit: "C" } }, { temperature: { value: 22, unit: "K" } }, { defog: "auto" }])(
    "rejects %j", (value) => {
      expect(validHvacRemoteArgument(schemaOf(raw), value)).toBe(false);
    });

  test.each([
    ["an unknown property", { ...raw, properties: { ...raw.properties, seatHeat: { type: "string", enum: ["on"] } } }],
    ["an unknown keyword", { ...raw, oneOf: [] }],
    ["an object additionalProperties", { ...raw, additionalProperties: {} }],
    ["no properties", { ...raw, properties: {} }],
    ["required naming an absent property", { ...raw, required: ["seatHeat"] }],
    ["a widened defog enum", { ...raw, properties: { ...raw.properties, defog: { type: "string", enum: ["on", "auto"] } } }],
    ["a temperature without unit", { ...raw, properties: { ...raw.properties, temperature: { type: "object", properties: { value: { type: "number" } }, required: ["value"] } } }],
    ["a pattern on defog", { ...raw, properties: { ...raw.properties, defog: { type: "string", enum: ["on"], pattern: "x" } } }]
  ])("rejects %s, rather than dropping its constraint", (_name, schema) => {
    expect(parseHvacRemoteArgumentSchema(schema)).toBeUndefined();
  });

  test("respects required properties", () => {
    const schema = { ...raw, required: ["defog"] };
    expect(parseHvacRemoteArgumentSchema(schema)!.required).toEqual(["defog"]);
    expect(validHvacRemoteArgument(schemaOf(schema), {})).toBe(false);
    expect(validHvacRemoteArgument(schemaOf(schema), { defog: "on" })).toBe(true);
  });

  test("does not cross-accept the setColor contract", () => {
    const color = { type: "object", properties: { hue: { type: "number" }, saturation: { type: "number" } } };
    expect(parseHvacRemoteArgumentSchema(color)).toBeUndefined();
    expect(parseColorArgumentSchema(raw)).toBeUndefined();
    expect(validColorArgument(schemaOf(raw), { defog: "on" })).toBe(false);
    expect(validHvacRemoteArgument(schemaOf(color), { hue: 1, saturation: 2 })).toBe(false);
  });
});
