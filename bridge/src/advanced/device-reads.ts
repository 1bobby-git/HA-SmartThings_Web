/**
 * Allowlist parsers for the Advanced device event history and device
 * preferences, read on demand for one device. Device, location and account
 * identifiers in the answer are dropped.
 */
import { AdvancedSessionError } from "./authenticated-session.js";

export interface DeviceHistoryEvent {
  time: string;
  component: string;
  capability: string;
  attribute: string;
  value: string | number | boolean | null;
  unit?: string;
  text?: string;
}

export interface DevicePreference {
  name: string;
  title?: string;
  description?: string;
  type: string;
  value: string | number | boolean | null;
  defaultValue?: string | number | boolean;
  range?: string;
  options?: Record<string, string>;
}

export const MAX_HISTORY_EVENTS = 20;
const MAX_PREFERENCES = 100;
const MAX_OPTIONS = 50;
const TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function token(value: unknown): string | undefined {
  return typeof value === "string" && TOKEN.test(value) ? value : undefined;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !CONTROL.test(trimmed) ? trimmed : undefined;
}

function primitive(value: unknown): string | number | boolean | null | undefined {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  return text(value, 512);
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function parseDeviceHistory(value: unknown, limit = MAX_HISTORY_EVENTS): DeviceHistoryEvent[] {
  const items = record(value)?.items;
  if (!Array.isArray(items)) throw new AdvancedSessionError("advanced_response_invalid", "history");
  const result: DeviceHistoryEvent[] = [];
  for (const raw of items) {
    if (result.length >= Math.min(limit, MAX_HISTORY_EVENTS)) break;
    const item = record(raw);
    if (!item) continue;
    const time = timestamp(item.time ?? item.epoch);
    const component = token(item.component);
    const capability = token(item.capability);
    const attribute = token(item.attribute);
    const eventValue = primitive(item.value);
    if (!time || !component || !capability || !attribute || eventValue === undefined) continue;
    const unit = text(item.unit, 32);
    const label = text(item.text, 255);
    result.push({ time, component, capability, attribute, value: eventValue,
      ...(unit ? { unit } : {}), ...(label ? { text: label } : {}) });
  }
  return result;
}

export function parseDevicePreferences(value: unknown): DevicePreference[] {
  if (!Array.isArray(value)) throw new AdvancedSessionError("advanced_response_invalid", "device_preferences");
  const result: DevicePreference[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (result.length >= MAX_PREFERENCES) break;
    const item = record(raw);
    const name = token(item?.name);
    const type = token(item?.type);
    if (!item || !name || !type || seen.has(name)) continue;
    const current = primitive(item.value);
    if (current === undefined) continue;
    seen.add(name);
    const preference: DevicePreference = { name, type, value: current };
    const title = text(item.title, 255);
    const description = text(item.description, 1024);
    const fallback = primitive(item.defaultValue);
    const range = text(item.range, 64);
    if (title) preference.title = title;
    if (description) preference.description = description;
    if (fallback !== undefined && fallback !== null) preference.defaultValue = fallback;
    if (range && range !== "0..0") preference.range = range;
    const options = record(item.options);
    if (options) {
      const entries = Object.entries(options)
        .filter(([key, label]) => token(key) && text(label, 255))
        .slice(0, MAX_OPTIONS) as [string, string][];
      if (entries.length > 0) preference.options = Object.fromEntries(entries.map(([key, label]) => [key, label.trim()]));
    }
    result.push(preference);
  }
  return result;
}
