/**
 * Parser for the Find (tag) position the Advanced proxy serves at
 * clientv1/chaser/geolocations. The endpoint is unofficial and may change;
 * only an allowlist of fields is read, so account, phone, network and node
 * identifiers in the response never leave this function.
 */
export interface FindGeolocation {
  latitude: number;
  longitude: number;
  lastUpdateTime: string;
  accuracy?: number;
  speed?: number;
  heading?: number;
  method?: string;
  valid?: boolean;
}

const NUMBER_TEXT = /^-?\d{1,7}(?:\.\d{1,15})?$/u;
const METHOD = /^[A-Za-z0-9_-]{1,32}$/u;
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

export function parseFindGeolocation(
  value: unknown,
  rawDeviceId: string,
  nowMs: number
): FindGeolocation | undefined {
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined;
  const item = value.items.find((entry) => isRecord(entry) && entry.deviceId === rawDeviceId);
  if (!isRecord(item)) return undefined;
  if (item.resultCode !== undefined && item.resultCode !== "200" && item.resultCode !== 200) {
    return undefined;
  }
  if (!Array.isArray(item.geolocations)) return undefined;
  let best: FindGeolocation | undefined;
  let bestMs = -1;
  for (const entry of item.geolocations) {
    if (!isRecord(entry)) continue;
    const updatedMs = entry.lastUpdateTime;
    if (
      typeof updatedMs !== "number" ||
      !Number.isSafeInteger(updatedMs) ||
      updatedMs <= 0 ||
      updatedMs > nowMs + FUTURE_SLACK_MS ||
      updatedMs <= bestMs
    ) {
      continue;
    }
    const latitude = numberOf(entry.latitude);
    const longitude = numberOf(entry.longitude);
    if (
      latitude === undefined ||
      longitude === undefined ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      continue;
    }
    const position: FindGeolocation = {
      latitude,
      longitude,
      lastUpdateTime: new Date(updatedMs).toISOString()
    };
    const accuracy = numberOf(entry.accuracy);
    if (accuracy !== undefined && accuracy >= 0 && accuracy <= 1_000_000) position.accuracy = accuracy;
    const speed = numberOf(entry.speed);
    if (speed !== undefined && speed >= 0 && speed <= 10_000) position.speed = speed;
    const heading = numberOf(entry.heading);
    if (heading !== undefined && heading >= 0 && heading <= 360) position.heading = heading;
    if (typeof entry.method === "string" && METHOD.test(entry.method)) position.method = entry.method;
    if (typeof entry.valid === "boolean") position.valid = entry.valid;
    best = position;
    bestMs = updatedMs;
  }
  return best;
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || !NUMBER_TEXT.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
