/**
 * Allowlist parsers for location modes and rules read through the Advanced
 * proxy. Rule actions, owners, icons and metadata never leave these functions.
 */
import { AdvancedSessionError } from "./authenticated-session.js";

export interface ParsedLocationMode {
  rawId: string;
  name: string;
  label: string;
}

export interface ParsedLocationModes {
  items: ParsedLocationMode[];
  canSet: boolean;
}

export interface ParsedRule {
  rawId: string;
  name: string;
  enabled: boolean;
  executionLocation?: "Local" | "Cloud";
  updatedAt: string | null;
  executedAt: string | null;
}

const MAX_MODES = 50;
const MAX_RULES = 500;
const MAX_TEXT = 255;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const RAW_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

export function parseLocationModes(value: unknown): ParsedLocationModes {
  const items = itemsOf(value, "location_modes");
  const result: ParsedLocationMode[] = [];
  const seen = new Set<string>();
  let canSet = false;
  for (const item of items) {
    if (result.length >= MAX_MODES) break;
    if (!isRecord(item)) continue;
    const rawId = rawIdOf(item.id);
    const name = textOf(item.name);
    const label = textOf(item.label) ?? name;
    if (!rawId || !label || seen.has(rawId)) continue;
    seen.add(rawId);
    result.push({ rawId, name: name ?? label, label });
    if (Array.isArray(item.allowed) && item.allowed.includes("w:modes")) canSet = true;
  }
  return { items: result, canSet };
}

export function parseCurrentMode(value: unknown): string {
  if (!isRecord(value)) throw new AdvancedSessionError("advanced_response_invalid", "location_modes");
  const rawId = rawIdOf(value.id);
  if (!rawId) throw new AdvancedSessionError("advanced_response_invalid", "location_modes");
  return rawId;
}

export function parseRules(value: unknown): ParsedRule[] {
  const items = itemsOf(value, "rules");
  const result: ParsedRule[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (result.length >= MAX_RULES) break;
    if (!isRecord(item)) continue;
    if (isRecord(item.meta) && item.meta.hidden === true) continue;
    const rawId = rawIdOf(item.id);
    const name = textOf(item.name);
    if (!rawId || !name || seen.has(rawId)) continue;
    if (item.status !== "Enabled" && item.status !== "Disabled") continue;
    seen.add(rawId);
    const rule: ParsedRule = {
      rawId,
      name,
      enabled: item.status === "Enabled",
      updatedAt: timestampOf(item.dateUpdated),
      executedAt: timestampOf(item.dateExecuted)
    };
    if (item.executionLocation === "Local" || item.executionLocation === "Cloud") {
      rule.executionLocation = item.executionLocation;
    }
    result.push(rule);
  }
  return result;
}

function itemsOf(value: unknown, endpoint: "rules" | "location_modes"): unknown[] {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new AdvancedSessionError("advanced_response_invalid", endpoint);
  }
  return value.items;
}

function rawIdOf(value: unknown): string | undefined {
  return typeof value === "string" && RAW_ID.test(value) ? value : undefined;
}

function textOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= MAX_TEXT && !CONTROL.test(text) ? text : undefined;
}

function timestampOf(value: unknown): string | null {
  if (typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value))) {
    return new Date(Date.parse(value)).toISOString();
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
