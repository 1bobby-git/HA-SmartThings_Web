/**
 * Allowlisted hub facts from the Advanced device row (`hub.hubData`).
 * Serial numbers, EUIs, node/home/PAN ids, MAC, IP, Wi-Fi SSID, keys and
 * certificates are never read.
 */
export type HubRadioState = "ok" | "failed" | "disabled";

export interface BridgeHubInfo {
  firmwareVersion?: string;
  hardwareType?: string;
  zigbeeChannel?: number;
  zigbeeFirmware?: string;
  zwaveRegion?: string;
  zwaveVersion?: string;
  zigbeeRadio?: HubRadioState;
  zwaveRadio?: HubRadioState;
  availability?: Partial<Record<HubProtocol, string>>;
}

export const HUB_PROTOCOLS = ["zigbee", "zwave", "thread", "matter", "lan"] as const;
export type HubProtocol = (typeof HUB_PROTOCOLS)[number];

const TEXT = /^[A-Za-z0-9 ._:+()/-]{1,64}$/u;
const TOKEN = /^[A-Za-z0-9_.-]{1,32}$/u;
const RADIO_STATES = new Set<HubRadioState>(["ok", "failed", "disabled"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && TEXT.test(value) && !value.includes("[REDACTED]") ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function radio(enabled: unknown, functional: unknown): HubRadioState | undefined {
  const on = flag(enabled);
  const works = flag(functional);
  if (on === false) return "disabled";
  if (on === true && works !== undefined) return works ? "ok" : "failed";
  return undefined;
}

type Loose<T> = { [K in keyof T]?: T[K] | undefined };

function compact(info: Loose<BridgeHubInfo>): BridgeHubInfo | undefined {
  const result = Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined)) as BridgeHubInfo;
  if (result.availability && Object.keys(result.availability).length === 0) delete result.availability;
  return Object.keys(result).length > 0 ? result : undefined;
}

/** From a sanitized Advanced device row's `hub` object. */
export function hubInfoFromAdvanced(value: unknown): BridgeHubInfo | undefined {
  const hub = record(value);
  if (!hub) return undefined;
  const data = record(hub.hubData) ?? {};
  const availability: Partial<Record<HubProtocol, string>> = {};
  for (const protocol of HUB_PROTOCOLS) {
    const candidate = data[`${protocol}Availability`];
    if (typeof candidate === "string" && TOKEN.test(candidate)) availability[protocol] = candidate;
  }
  const channel = typeof data.zigbeeChannel === "number" ? data.zigbeeChannel
    : typeof data.zigbeeChannel === "string" ? Number(data.zigbeeChannel) : NaN;
  return compact({
    firmwareVersion: text(hub.firmwareVersion),
    hardwareType: text(data.hardwareType),
    zigbeeChannel: Number.isInteger(channel) && channel >= 11 && channel <= 26 ? channel : undefined,
    zigbeeFirmware: text(data.zigbeeFirmware),
    zwaveRegion: text(data.zwaveRegion),
    zwaveVersion: text(data.zwaveVersion),
    zigbeeRadio: radio(data.zigbeeRadioEnabled, data.zigbeeRadioFunctional),
    zwaveRadio: radio(data.zwaveRadioEnabled, data.zwaveRadioFunctional),
    availability
  });
}

/** From the store's own persisted shape; null means the stored value is invalid. */
export function storedHubInfo(value: unknown): BridgeHubInfo | undefined | null {
  if (value === undefined) return undefined;
  const row = record(value);
  if (!row) return null;
  const availabilityRow = row.availability === undefined ? {} : record(row.availability);
  if (!availabilityRow) return null;
  const availability: Partial<Record<HubProtocol, string>> = {};
  for (const protocol of HUB_PROTOCOLS) {
    const candidate = availabilityRow[protocol];
    if (candidate === undefined) continue;
    if (typeof candidate !== "string" || !TOKEN.test(candidate)) return null;
    availability[protocol] = candidate;
  }
  const state = (candidate: unknown): HubRadioState | undefined | null =>
    candidate === undefined ? undefined : RADIO_STATES.has(candidate as HubRadioState) ? candidate as HubRadioState : null;
  const zigbeeRadio = state(row.zigbeeRadio);
  const zwaveRadio = state(row.zwaveRadio);
  if (zigbeeRadio === null || zwaveRadio === null) return null;
  const channel = row.zigbeeChannel;
  if (channel !== undefined && (typeof channel !== "number" || !Number.isInteger(channel) || channel < 11 || channel > 26)) return null;
  for (const key of ["firmwareVersion", "hardwareType", "zigbeeFirmware", "zwaveRegion", "zwaveVersion"] as const) {
    if (row[key] !== undefined && text(row[key]) === undefined) return null;
  }
  return compact({
    firmwareVersion: text(row.firmwareVersion),
    hardwareType: text(row.hardwareType),
    zigbeeChannel: channel as number | undefined,
    zigbeeFirmware: text(row.zigbeeFirmware),
    zwaveRegion: text(row.zwaveRegion),
    zwaveVersion: text(row.zwaveVersion),
    zigbeeRadio,
    zwaveRadio,
    availability
  }) ?? null;
}
