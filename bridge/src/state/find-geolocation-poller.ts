import type { FindGeolocation } from "../advanced/find-geolocation.js";

/** Outcome-only diagnostics: never carry positions or identifiers. */
export interface FindGeolocationDiagnostic {
  outcome: "ok" | "empty" | "failed" | "paused";
  code?: string;
  status?: number;
}

export interface FindGeolocationPollerOptions {
  enabled: boolean;
  intervalMs: number;
  candidates: () => string[];
  read: (deviceId: string) => Promise<FindGeolocation | undefined>;
  apply: (deviceId: string, position: FindGeolocation) => void;
  canRun: () => boolean;
  now?: () => number;
  onDiagnostic?: (diagnostic: FindGeolocationDiagnostic) => void;
}

export const MAX_FIND_DEVICES = 50;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const AUTH_PAUSE_BASE_MS = 30 * 60 * 1000;
const SHORT_RETRY_BASE_MS = 60 * 1000;
const ENDPOINT_FAILURE_LIMIT = 3;

interface DueEntry {
  nextDueAtMs: number;
  failures: number;
}

/**
 * Reads the Find position of tag-like devices one request per tick, serially.
 * Driven by the bridge's existing reconciliation heartbeat; it owns no timer and
 * keeps no positions, only when each device is due again.
 */
export class FindGeolocationPoller {
  readonly #due = new Map<string, DueEntry>();
  readonly #now: () => number;
  #inFlight = false;
  #endpointRetryAtMs = 0;
  #authPauses = 0;
  #endpointFailures = 0;
  #lastDiagnostic = "";

  constructor(private readonly options: FindGeolocationPollerOptions) {
    this.#now = options.now ?? Date.now;
  }

  async tick(): Promise<void> {
    if (!this.options.enabled || this.#inFlight) return;
    const now = this.#now();
    if (now < this.#endpointRetryAtMs) return;
    let candidates: string[];
    try {
      if (!this.options.canRun()) return;
      candidates = this.options.candidates().slice(0, MAX_FIND_DEVICES);
    } catch {
      return;
    }
    const active = new Set(candidates);
    for (const id of [...this.#due.keys()]) {
      if (!active.has(id)) this.#due.delete(id);
    }
    if (candidates.length === 0) return;
    let pick: string | undefined;
    let pickDue = Number.POSITIVE_INFINITY;
    for (const id of candidates) {
      const dueAt = this.#due.get(id)?.nextDueAtMs ?? 0;
      if (dueAt <= now && dueAt < pickDue) {
        pick = id;
        pickDue = dueAt;
      }
    }
    if (pick === undefined) return;
    const deviceId = pick;
    const entry = this.#due.get(deviceId) ?? { nextDueAtMs: 0, failures: 0 };
    this.#inFlight = true;
    try {
      const position = await this.options.read(deviceId);
      this.#authPauses = 0;
      this.#endpointFailures = 0;
      entry.failures = 0;
      if (position) {
        this.options.apply(deviceId, position);
        entry.nextDueAtMs = now + this.options.intervalMs;
        this.#diagnose({ outcome: "ok" });
      } else {
        entry.nextDueAtMs = now + 3 * this.options.intervalMs;
        this.#diagnose({ outcome: "empty" });
      }
    } catch (error) {
      const code = errorCode(error);
      const status = errorStatus(error);
      entry.failures += 1;
      if (code === "advanced_authentication_failed" || code === "advanced_permission_denied") {
        this.#endpointRetryAtMs = now + Math.min(SIX_HOURS_MS, AUTH_PAUSE_BASE_MS * 2 ** this.#authPauses);
        this.#authPauses += 1;
        entry.nextDueAtMs = now;
        this.#diagnose({ outcome: "paused", code, ...(status ? { status } : {}) });
      } else if (code === "advanced_http_error" || code === "advanced_response_invalid") {
        this.#endpointFailures += 1;
        entry.nextDueAtMs = now + Math.min(SIX_HOURS_MS, this.options.intervalMs * 2 ** entry.failures);
        if (this.#endpointFailures >= ENDPOINT_FAILURE_LIMIT) {
          this.#endpointRetryAtMs = now + SIX_HOURS_MS;
          this.#endpointFailures = 0;
          this.#diagnose({ outcome: "paused", code, ...(status ? { status } : {}) });
        } else {
          this.#diagnose({ outcome: "failed", code, ...(status ? { status } : {}) });
        }
      } else {
        entry.nextDueAtMs = now + Math.min(this.options.intervalMs, SHORT_RETRY_BASE_MS * 2 ** (entry.failures - 1));
        this.#diagnose({ outcome: "failed", code });
      }
    } finally {
      this.#due.set(deviceId, entry);
      this.#inFlight = false;
    }
  }

  #diagnose(diagnostic: FindGeolocationDiagnostic): void {
    const key = `${diagnostic.outcome}:${diagnostic.code ?? ""}:${diagnostic.status ?? ""}`;
    if (key === this.#lastDiagnostic) return;
    this.#lastDiagnostic = key;
    try { this.options.onDiagnostic?.(diagnostic); } catch { /* Diagnostics never affect polling. */ }
  }
}

const SAFE_CODE = /^[a-z_]{1,64}$/u;

function errorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : error instanceof Error ? error.message : undefined;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : "unknown";
}

function errorStatus(error: unknown): number | undefined {
  const status = typeof error === "object" && error !== null && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}
