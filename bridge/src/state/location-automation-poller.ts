import { AdvancedSessionError } from "../advanced/authenticated-session.js";

export type LocationAutomationPart = "current_mode" | "modes" | "rules";

/** Outcome-only diagnostics: never identifiers, names or ids. */
export interface LocationAutomationDiagnostic {
  part: LocationAutomationPart;
  outcome: "ok" | "failed" | "paused" | "unsupported";
  code?: string;
  status?: number;
}

export interface LocationAutomationPollerOptions {
  enabled: boolean;
  locations: () => string[];
  /** Reads one part of one location and applies it; true when published data changed. */
  read: (locationId: string, part: LocationAutomationPart) => Promise<boolean>;
  onChanged: () => void;
  canRun: () => boolean;
  now?: () => number;
  intervalsMs?: Partial<Record<LocationAutomationPart, number>>;
  onDiagnostic?: (diagnostic: LocationAutomationDiagnostic) => void;
}

export const MAX_AUTOMATION_LOCATIONS = 10;
const DEFAULT_INTERVALS: Record<LocationAutomationPart, number> = {
  current_mode: 60_000,
  modes: 6 * 60 * 60_000,
  rules: 15 * 60_000
};
const PARTS: readonly LocationAutomationPart[] = ["modes", "current_mode", "rules"];
const AUTH_PAUSE_MS = 30 * 60_000;
const UNSUPPORTED_PAUSE_MS = 6 * 60 * 60_000;
const RETRY_BASE_MS = 60_000;

/**
 * Serial reader for location modes and rules. Driven by the bridge heartbeat:
 * it owns no timer and does at most one read per tick.
 */
export class LocationAutomationPoller {
  readonly #due = new Map<string, { atMs: number; failures: number }>();
  readonly #now: () => number;
  readonly #intervals: Record<LocationAutomationPart, number>;
  #inFlight = false;
  #pausedUntilMs = 0;
  readonly #lastDiagnostic = new Map<LocationAutomationPart, string>();

  constructor(private readonly options: LocationAutomationPollerOptions) {
    this.#now = options.now ?? Date.now;
    this.#intervals = { ...DEFAULT_INTERVALS, ...options.intervalsMs };
  }

  /** Re-read soon: after a write, a reconnect or a reconciliation. */
  markDue(locationId?: string, part?: LocationAutomationPart): void {
    for (const key of [...this.#due.keys()]) {
      const [location, keyPart] = key.split("\0") as [string, LocationAutomationPart];
      if ((locationId === undefined || location === locationId) && (part === undefined || keyPart === part)) {
        this.#due.set(key, { atMs: 0, failures: 0 });
      }
    }
  }

  reset(): void {
    this.#due.clear();
    this.#pausedUntilMs = 0;
  }

  async tick(): Promise<void> {
    if (!this.options.enabled || this.#inFlight) return;
    const now = this.#now();
    if (now < this.#pausedUntilMs) return;
    let locations: string[];
    try {
      if (!this.options.canRun()) return;
      locations = this.options.locations().slice(0, MAX_AUTOMATION_LOCATIONS);
    } catch {
      return;
    }
    const active = new Set<string>();
    let next: { key: string; location: string; part: LocationAutomationPart; atMs: number } | undefined;
    for (const location of locations) {
      for (const part of PARTS) {
        const key = `${location}\0${part}`;
        active.add(key);
        const entry = this.#due.get(key) ?? { atMs: 0, failures: 0 };
        if (!this.#due.has(key)) this.#due.set(key, entry);
        if (entry.atMs <= now && (!next || entry.atMs < next.atMs)) next = { key, location, part, atMs: entry.atMs };
      }
    }
    for (const key of [...this.#due.keys()]) if (!active.has(key)) this.#due.delete(key);
    if (!next) return;
    this.#inFlight = true;
    try {
      const changed = await this.options.read(next.location, next.part);
      this.#due.set(next.key, { atMs: this.#now() + this.#intervals[next.part], failures: 0 });
      this.#diagnostic({ part: next.part, outcome: "ok" });
      if (changed) this.options.onChanged();
    } catch (error) {
      this.#failed(next.key, next.part, error);
    } finally {
      this.#inFlight = false;
    }
  }

  #failed(key: string, part: LocationAutomationPart, error: unknown): void {
    const status = error instanceof AdvancedSessionError ? error.status : undefined;
    const code = error instanceof AdvancedSessionError ? error.code : "read_failed";
    const now = this.#now();
    if (status === 401 || code === "advanced_authentication_failed") {
      this.#pausedUntilMs = now + AUTH_PAUSE_MS;
      this.#diagnostic({ part, outcome: "paused", code, ...(status ? { status } : {}) });
      return;
    }
    if (status === 403 || status === 404) {
      this.#due.set(key, { atMs: now + UNSUPPORTED_PAUSE_MS, failures: 0 });
      this.#diagnostic({ part, outcome: "unsupported", code, status });
      return;
    }
    const failures = (this.#due.get(key)?.failures ?? 0) + 1;
    const delay = Math.min(this.#intervals[part], RETRY_BASE_MS * 2 ** (failures - 1));
    this.#due.set(key, { atMs: now + delay, failures });
    this.#diagnostic({ part, outcome: "failed", code, ...(status ? { status } : {}) });
  }

  #diagnostic(diagnostic: LocationAutomationDiagnostic): void {
    // Repeated identical outcomes are logged once, not every heartbeat.
    const text = JSON.stringify(diagnostic);
    if (this.#lastDiagnostic.get(diagnostic.part) === text) return;
    this.#lastDiagnostic.set(diagnostic.part, text);
    try { this.options.onDiagnostic?.(diagnostic); } catch { /* diagnostics never change polling */ }
  }
}
