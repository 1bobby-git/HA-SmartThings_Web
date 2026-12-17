import type { AdvancedCapabilitySchema } from "./types.js";

// vehicleHvacRemoteSwitch.on(hvacRemote) is the only vehicle command with an
// object argument. Support exactly that published HvacRemoteMap contract, not
// arbitrary JSON Schema: unknown properties or keywords fail closed and the
// command is then omitted as schema_invalid.
const PROPERTIES = ["ignitionDuration", "temperature", "defog"] as const;
type HvacRemoteProperty = typeof PROPERTIES[number];
const ANNOTATIONS = new Set(["title", "description"]);
const OBJECT_KEYS = new Set(["type", "properties", "required", "additionalProperties"]);
const TEMPERATURE_UNITS = ["F", "C"] as const;
const DEFOG_VALUES = ["on", "off"] as const;
// The official detail view offers 0..100 minutes. The definition only says
// minimum 0, so intersect it with that range instead of passing an unbounded value.
const DURATION_MINIMUM = 0;
const DURATION_MAXIMUM = 100;

export function parseHvacRemoteArgumentSchema(value: unknown): AdvancedCapabilitySchema | undefined {
  if (!objectSchema(value) || !record(value.properties)) return undefined;
  const entries = Object.entries(value.properties);
  if (entries.length === 0 || !entries.every(([key, entry]) => isProperty(key) && record(entry))) return undefined;
  const present = new Set(entries.map(([key]) => key));
  const required = parseRequired(value.required, present);
  if (!required) return undefined;
  const properties: Record<string, AdvancedCapabilitySchema> = {};
  for (const key of PROPERTIES) {
    const raw = value.properties[key];
    if (raw === undefined) continue;
    const parsed = key === "ignitionDuration"
      ? parseDuration(raw)
      : key === "temperature"
        ? parseTemperature(raw)
        : parseStringEnum(raw, DEFOG_VALUES);
    if (!parsed) return undefined;
    properties[key] = parsed;
  }
  // Never send extra keys, whatever the definition permits.
  return { type: "object", properties, required, additionalProperties: false };
}

export function validHvacRemoteArgument(schema: AdvancedCapabilitySchema, value: unknown): boolean {
  const parsed = parseHvacRemoteArgumentSchema(schema);
  if (!parsed || !record(value)) return false;
  const properties = parsed.properties as Record<string, AdvancedCapabilitySchema>;
  const keys = Object.keys(value);
  if (!keys.every((key) => key in properties)) return false;
  if (!(parsed.required as string[]).every((key) => key in value)) return false;
  return keys.every((key) => validProperty(properties[key]!, value[key]));
}

function validProperty(schema: AdvancedCapabilitySchema, value: unknown): boolean {
  if (schema.type === "object") {
    const properties = schema.properties as Record<string, AdvancedCapabilitySchema>;
    if (!record(value)) return false;
    const keys = Object.keys(value);
    return keys.length === 2 && "value" in value && "unit" in value &&
      validProperty(properties.value!, value.value) && validProperty(properties.unit!, value.unit);
  }
  if (schema.type === "string") {
    return typeof value === "string" && (schema.enum ?? []).includes(value);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (schema.type === "integer" && !Number.isSafeInteger(value)) return false;
  return value >= schema.minimum! && value <= schema.maximum!;
}

function parseDuration(value: unknown): AdvancedCapabilitySchema | undefined {
  if (!leafSchema(value, ["type", "minimum", "maximum"]) || value.type !== "integer") return undefined;
  const bounds = parseBounds(value, DURATION_MINIMUM, DURATION_MAXIMUM, true);
  return bounds ? { type: "integer", ...bounds } : undefined;
}

function parseTemperature(value: unknown): AdvancedCapabilitySchema | undefined {
  if (!objectSchema(value) || !record(value.properties)) return undefined;
  const keys = Object.keys(value.properties);
  if (keys.length !== 2 || !record(value.properties.value) || !record(value.properties.unit)) return undefined;
  if (!Array.isArray(value.required) || value.required.length !== 2 ||
      !value.required.includes("value") || !value.required.includes("unit")) return undefined;
  const raw = value.properties.value;
  if (!leafSchema(raw, ["type", "minimum", "maximum"]) || (raw.type !== "number" && raw.type !== "integer")) return undefined;
  const bounds = parseBounds(raw, -Number.MAX_VALUE, Number.MAX_VALUE, raw.type === "integer");
  const unit = parseStringEnum(value.properties.unit, TEMPERATURE_UNITS);
  if (!bounds || !unit) return undefined;
  return {
    type: "object",
    properties: { value: { type: raw.type, ...bounds }, unit },
    required: ["value", "unit"],
    additionalProperties: false
  };
}

function parseStringEnum(
  value: unknown,
  allowed: readonly string[]
): AdvancedCapabilitySchema | undefined {
  if (!leafSchema(value, ["type", "enum"]) || value.type !== "string" || !Array.isArray(value.enum)) return undefined;
  const values = value.enum;
  if (values.length === 0 || new Set(values).size !== values.length ||
      !values.every((entry) => typeof entry === "string" && allowed.includes(entry))) return undefined;
  return { type: "string", enum: [...values] };
}

function parseBounds(
  value: Record<string, unknown>,
  floor: number,
  ceiling: number,
  integer: boolean
): { minimum: number; maximum: number } | undefined {
  if ((value.minimum !== undefined && !finite(value.minimum)) ||
      (value.maximum !== undefined && !finite(value.maximum))) return undefined;
  const minimum = Math.max(floor, (value.minimum as number | undefined) ?? floor);
  const maximum = Math.min(ceiling, (value.maximum as number | undefined) ?? ceiling);
  if (minimum > maximum || (integer && Math.ceil(minimum) > Math.floor(maximum))) return undefined;
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) return undefined;
  return { minimum, maximum };
}

function parseRequired(value: unknown, present: ReadonlySet<string>): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || new Set(value).size !== value.length ||
      !value.every((key) => typeof key === "string" && present.has(key))) return undefined;
  return PROPERTIES.filter((key) => value.includes(key));
}

function objectSchema(value: unknown): value is Record<string, unknown> {
  if (!record(value) || value.type !== "object") return false;
  if (value.additionalProperties !== undefined && typeof value.additionalProperties !== "boolean") return false;
  return Object.entries(value).every(([key, entry]) => OBJECT_KEYS.has(key) ||
    (ANNOTATIONS.has(key) && typeof entry === "string"));
}

function leafSchema(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.entries(value).every(([key, entry]) => keys.includes(key) ||
    (ANNOTATIONS.has(key) && typeof entry === "string"));
}

function isProperty(value: string): value is HvacRemoteProperty {
  return (PROPERTIES as readonly string[]).includes(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
