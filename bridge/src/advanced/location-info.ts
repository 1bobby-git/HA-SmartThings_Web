/**
 * Allowlist parsers for one location's details and its installed apps, read
 * on demand. Owner, account, app and principal identifiers, icons, UI plugin
 * data and notices are dropped.
 */
import { AdvancedSessionError } from "./authenticated-session.js";

export interface LocationInfo {
  name: string;
  countryCode?: string;
  timeZoneId?: string;
  locale?: string;
  temperatureScale?: "C" | "F";
  latitude?: number;
  longitude?: number;
  regionRadius?: number;
}

export interface InstalledAppInfo {
  displayName: string;
  type?: string;
  status?: string;
  classifications?: string[];
  createdDate?: string;
  lastUpdatedDate?: string;
}

const MAX_APPS = 200;
const TOKEN = /^[A-Za-z0-9_.:/+-]{1,64}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max = 255): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !CONTROL.test(trimmed) ? trimmed : undefined;
}

function token(value: unknown): string | undefined {
  return typeof value === "string" && TOKEN.test(value) ? value : undefined;
}

function finite(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function parseLocationInfo(value: unknown): LocationInfo {
  const row = record(value);
  const name = text(row?.name);
  if (!row || !name) throw new AdvancedSessionError("advanced_response_invalid", "locations");
  const info: LocationInfo = { name };
  const countryCode = token(row.countryCode);
  const timeZoneId = token(row.timeZoneId);
  const locale = token(row.locale);
  const latitude = finite(row.latitude, -90, 90);
  const longitude = finite(row.longitude, -180, 180);
  const regionRadius = finite(row.regionRadius, 0, 1_000_000);
  if (countryCode) info.countryCode = countryCode;
  if (timeZoneId) info.timeZoneId = timeZoneId;
  if (locale) info.locale = locale;
  if (row.temperatureScale === "C" || row.temperatureScale === "F") info.temperatureScale = row.temperatureScale;
  // 0,0 is SmartThings' "not set", not a place.
  if (latitude !== undefined && longitude !== undefined && (latitude !== 0 || longitude !== 0)) {
    info.latitude = latitude;
    info.longitude = longitude;
  }
  if (regionRadius !== undefined) info.regionRadius = regionRadius;
  return info;
}

export interface InstalledAppsPage {
  items: InstalledAppInfo[];
  /** The service has more pages than this first one. */
  truncated: boolean;
}

export function parseInstalledApps(value: unknown): InstalledAppsPage {
  const row = record(value);
  if (!row || !Array.isArray(row.items)) throw new AdvancedSessionError("advanced_response_invalid", "installed_apps");
  const items: InstalledAppInfo[] = [];
  for (const raw of row.items) {
    if (items.length >= MAX_APPS) break;
    const app = record(raw);
    const displayName = text(app?.displayName);
    if (!app || !displayName) continue;
    const info: InstalledAppInfo = { displayName };
    const type = token(app.installedAppType);
    const status = token(app.installedAppStatus);
    const createdDate = isoDate(app.createdDate);
    const lastUpdatedDate = isoDate(app.lastUpdatedDate);
    const classifications = Array.isArray(app.classifications)
      ? app.classifications.map(token).filter((item): item is string => item !== undefined).slice(0, 10)
      : [];
    if (type) info.type = type;
    if (status) info.status = status;
    if (classifications.length) info.classifications = classifications;
    if (createdDate) info.createdDate = createdDate;
    if (lastUpdatedDate) info.lastUpdatedDate = lastUpdatedDate;
    items.push(info);
  }
  const next = record(record(row._links)?.next);
  return { items, truncated: Boolean(next && typeof next.href === "string" && next.href) || row.items.length > MAX_APPS };
}
