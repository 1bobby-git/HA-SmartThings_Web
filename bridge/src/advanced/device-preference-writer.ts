import type { AuthenticatedAdvancedSession } from "./authenticated-session.js";
import { AdvancedSessionError } from "./authenticated-session.js";
import type { DevicePreference } from "./device-reads.js";
import { advancedEndpoints } from "./endpoints.js";

export type PreferenceValue = string | number | boolean;
export type PreferenceWriteOutcome = "confirmed" | "already_confirmed";
export type PreferenceWriteErrorCode =
  | "device_not_found"
  | "unsupported_command"
  | "invalid_arguments"
  | "command_execution_failed"
  | "command_confirmation_timeout";

export class PreferenceWriteError extends Error {
  constructor(readonly code: PreferenceWriteErrorCode) {
    super(code);
    this.name = "PreferenceWriteError";
  }
}

interface StoredPreference {
  preferenceType: string;
  value: unknown;
}

const NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;
const TYPE = /^[A-Za-z]{1,32}$/u;
const WRITABLE_TYPES = new Set(["number", "integer", "decimal", "boolean", "enum", "enumeration", "text", "string"]);
const CONFIRM_RETRY_MS = 1_500;

function rangeOf(range: string | undefined): [number, number] | undefined {
  const match = range ? /^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/u.exec(range) : null;
  if (!match) return undefined;
  const low = Number(match[1]);
  const high = Number(match[2]);
  return Number.isFinite(low) && Number.isFinite(high) && low <= high ? [low, high] : undefined;
}

/** Checks a value against the device's own preference definition. */
export function validatePreferenceValue(definition: DevicePreference, value: PreferenceValue): boolean {
  const range = rangeOf(definition.range);
  switch (definition.type) {
    case "number":
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) && (!range || (value >= range[0] && value <= range[1]));
    case "decimal":
      return typeof value === "number" && Number.isFinite(value) && (!range || (value >= range[0] && value <= range[1]));
    case "boolean":
      return typeof value === "boolean";
    case "enum":
    case "enumeration":
      return typeof value === "string" && definition.options !== undefined && Object.hasOwn(definition.options, value);
    case "text":
    case "string": {
      if (typeof value !== "string" || value.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value)) return false;
      return !range || range[1] === 0 || (value.length >= range[0] && value.length <= range[1]);
    }
    default:
      return false;
  }
}

function parseStored(value: unknown): Record<string, StoredPreference> {
  const values = value !== null && typeof value === "object" ? (value as { values?: unknown }).values : undefined;
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new AdvancedSessionError("advanced_response_invalid", "device_preferences");
  }
  const result: Record<string, StoredPreference> = {};
  for (const [name, entry] of Object.entries(values as Record<string, unknown>)) {
    if (!NAME.test(name) || entry === null || typeof entry !== "object") continue;
    const preferenceType = (entry as { preferenceType?: unknown }).preferenceType;
    if (typeof preferenceType !== "string" || !TYPE.test(preferenceType)) continue;
    result[name] = { preferenceType, value: (entry as { value?: unknown }).value };
  }
  return result;
}

/**
 * Changes one device preference the way the SmartThings app does
 * (PUT api/devices/{id}/preferences/{name}), validated against the device's
 * own definition and confirmed by reading the value back.
 */
export class DevicePreferenceWriter {
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly session: AuthenticatedAdvancedSession,
    private readonly definitions: (deviceId: string) => Promise<DevicePreference[]>,
    sleep?: (ms: number) => Promise<void>
  ) {
    this.#sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async set(deviceId: string, name: string, value: PreferenceValue): Promise<PreferenceWriteOutcome> {
    if (!NAME.test(name)) throw new PreferenceWriteError("invalid_arguments");
    let definition: DevicePreference | undefined;
    try {
      definition = (await this.definitions(deviceId)).find((item) => item.name === name);
    } catch {
      throw new PreferenceWriteError("command_execution_failed");
    }
    if (!definition) throw new PreferenceWriteError("device_not_found");
    if (!WRITABLE_TYPES.has(definition.type)) throw new PreferenceWriteError("unsupported_command");
    if (!validatePreferenceValue(definition, value)) throw new PreferenceWriteError("invalid_arguments");
    const current = (await this.#values(deviceId))[name];
    if (!current) throw new PreferenceWriteError("device_not_found");
    if (current.value === value) return "already_confirmed";
    try {
      await this.session.request({
        endpoint: "device_preferences", method: "PUT",
        path: advancedEndpoints.devicePreference(deviceId, name),
        body: { preferenceType: current.preferenceType, value },
        timeoutMs: 15_000, allowEmptyResponse: true, apiVersion: "20170916"
      }, () => true);
    } catch {
      throw new PreferenceWriteError("command_execution_failed");
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await this.#sleep(CONFIRM_RETRY_MS);
      const after = await this.#values(deviceId).catch(() => undefined);
      if (after?.[name]?.value === value) return "confirmed";
    }
    throw new PreferenceWriteError("command_confirmation_timeout");
  }

  async #values(deviceId: string): Promise<Record<string, StoredPreference>> {
    try {
      return await this.session.request({
        endpoint: "device_preferences", method: "GET",
        path: advancedEndpoints.devicePreferences(deviceId),
        timeoutMs: 15_000, keeperOnly: true, apiVersion: "20170916"
      }, parseStored);
    } catch {
      throw new PreferenceWriteError("command_execution_failed");
    }
  }
}
