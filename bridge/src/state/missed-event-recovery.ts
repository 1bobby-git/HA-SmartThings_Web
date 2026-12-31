/** Reconnects when full reads keep finding changes that the open live connection never delivered. */
export interface MissedEventDiagnostic {
  attempt: number;
  missedChanges: number;
  quietMs: number;
  nextAttemptAfterMs: number;
}

// A socket that still answers keep-alives can have lost its event subscription.
// Silence alone proves nothing: a quiet home has no events either. A change that
// only the full read found, while no event at all arrived since, does.
const QUIET_MS = 60_000;
const DELIVERY_GRACE_MS = 15_000;
// The page needs time to subscribe; its first full read covers that gap.
const CONNECT_GRACE_MS = 30_000;
const MIN_GAP_MS = 5 * 60_000;
const MAX_GAP_MS = 2 * 60 * 60_000;
const HEALTHY_STREAM_MS = 30 * 60_000;
const MAX_REMEMBERED = 100;

export class MissedEventRecovery {
  #lastEventAtMs: number | undefined;
  #lastAttemptAtMs: number | undefined;
  #attempts = 0;
  /** Undelivered changes since the last event; one that is still fresh may yet arrive live. */
  #missed: number[] = [];

  constructor(private readonly options: {
    reconnect: () => void;
    /** Start of the current browser connection or of the latest reconnect. */
    connectedAtMs: () => number | undefined;
    now?: () => number;
    onDiagnostic?: (diagnostic: MissedEventDiagnostic) => void;
  }) {}

  /** A unique device event arrived live: earlier misses no longer describe this connection. */
  observeEvent(): void {
    this.#lastEventAtMs = this.#now();
    this.#missed = [];
  }

  /** Source times of the changes that one full read found before any live event did. */
  observeMissedChanges(changedAtMs: readonly number[]): void {
    const after = Math.max(this.#lastEventAtMs ?? 0, (this.#connectedAtMs() ?? this.#now()) + CONNECT_GRACE_MS);
    for (const at of changedAtMs) {
      if (at > after && this.#missed.length < MAX_REMEMBERED) this.#missed.push(at);
    }
    this.tick();
  }

  /** Runs an attempt that had to wait for a late event or for the back-off. */
  tick(): void {
    const now = this.#now();
    if (this.#missed.length === 0) return;
    // A reconnect by another path since then is judged by its own misses.
    const connectedAt = this.#connectedAtMs() ?? 0;
    this.#missed = this.#missed.filter((at) => at > connectedAt);
    const missedChanges = this.#missed.filter((at) => now - at >= DELIVERY_GRACE_MS).length;
    if (missedChanges === 0 || now - (this.#lastEventAtMs ?? 0) < QUIET_MS) return;
    const last = this.#lastAttemptAtMs;
    if (last !== undefined) {
      if (this.#lastEventAtMs !== undefined && this.#lastEventAtMs - last >= HEALTHY_STREAM_MS) this.#attempts = 0;
      if (this.#attempts > 0 && now - last < gapAfter(this.#attempts)) return;
    }
    this.#missed = [];
    this.#attempts += 1;
    this.#lastAttemptAtMs = now;
    try {
      this.options.onDiagnostic?.({ attempt: this.#attempts, missedChanges,
        quietMs: now - Math.max(this.#lastEventAtMs ?? 0, connectedAt),
        nextAttemptAfterMs: gapAfter(this.#attempts) });
    } catch { /* Diagnostics must not stop recovery. */ }
    this.options.reconnect();
  }

  #now(): number { return (this.options.now ?? Date.now)(); }
  #connectedAtMs(): number | undefined { return this.options.connectedAtMs(); }
}

function gapAfter(attempts: number): number {
  return Math.min(MAX_GAP_MS, MIN_GAP_MS * 2 ** Math.min(5, attempts - 1));
}
