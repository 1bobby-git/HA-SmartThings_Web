/** The add-on `log_level` choices, from most to least detailed. */
export const BRIDGE_LOG_LEVELS = ["trace", "debug", "info", "warning", "error"] as const;
export type BridgeLogLevel = (typeof BRIDGE_LOG_LEVELS)[number];

export interface BridgeLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Drop lines below the configured level. The bridge has no lines more detailed
 * than info, so trace, debug and info print the same; errors always print.
 */
export function createLeveledLog(level: BridgeLogLevel, target: BridgeLog = console): BridgeLog {
  const drop = (): void => undefined;
  return {
    info: level === "warning" || level === "error" ? drop : (message) => target.info(message),
    warn: level === "error" ? drop : (message) => target.warn(message),
    error: (message) => target.error(message)
  };
}

/** Let one line through per interval and count what was held back in between. */
export class LogThrottle {
  #lastAtMs: number | undefined;
  #suppressed = 0;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = () => performance.now()
  ) {}

  /** The number of lines held back since the last one, or undefined to stay quiet. */
  take(): number | undefined {
    const now = this.now();
    if (this.#lastAtMs !== undefined && now - this.#lastAtMs < this.intervalMs) {
      this.#suppressed += 1;
      return undefined;
    }
    const suppressed = this.#suppressed;
    this.#lastAtMs = now;
    this.#suppressed = 0;
    return suppressed;
  }
}
