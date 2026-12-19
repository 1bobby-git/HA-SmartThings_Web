import type { AuthenticatedAdvancedSession } from "./authenticated-session.js";
import { AdvancedSessionError } from "./authenticated-session.js";
import { advancedEndpoints, type AdvancedPrefix } from "./endpoints.js";

const HOP_STATUSES = new Set([404, 405, 501]);
const WRITE_TIMEOUT_MS = 10_000;

function hops(error: unknown): boolean {
  return error instanceof AdvancedSessionError && error.code === "advanced_http_error" &&
    typeof error.status === "number" && HOP_STATUSES.has(error.status);
}

const accept = (): true => true;

/**
 * Location mode and rule writes through the Advanced proxy. The write prefix is
 * not documented, so an idempotent PUT moves to the next prefix only when the
 * first answers "no such route" (404/405/501). A rule run is never replayed.
 */
export class LocationAutomationWriter {
  constructor(private readonly session: AuthenticatedAdvancedSession) {}

  async changeMode(locationId: string, modeId: string): Promise<void> {
    await this.#putWithHop(["api", "clientv1"], (prefix) => ({
      endpoint: "location_mode_write" as const,
      path: advancedEndpoints.locationCurrentMode(locationId, prefix),
      body: { modeId }
    }));
  }

  async setRuleStatus(ruleId: string, enabled: boolean, locationId: string): Promise<void> {
    await this.#putWithHop(["clientv1", "api"], (prefix) => ({
      endpoint: "rule_write" as const,
      path: advancedEndpoints.ruleStatus(ruleId, enabled, locationId, prefix)
    }));
  }

  async executeRule(ruleId: string, locationId: string): Promise<void> {
    await this.session.request({
      endpoint: "rule_write", method: "POST",
      path: advancedEndpoints.ruleExecute(ruleId, locationId, "clientv1"),
      timeoutMs: WRITE_TIMEOUT_MS, allowEmptyResponse: true
    }, accept);
  }

  async #putWithHop(
    prefixes: readonly AdvancedPrefix[],
    build: (prefix: AdvancedPrefix) => { endpoint: "location_mode_write" | "rule_write"; path: string; body?: unknown }
  ): Promise<void> {
    let last: unknown;
    for (const prefix of prefixes) {
      const request = build(prefix);
      try {
        await this.session.request({
          ...request, method: "PUT", timeoutMs: WRITE_TIMEOUT_MS,
          allowEmptyResponse: true
        }, accept);
        return;
      } catch (error) {
        last = error;
        if (!hops(error)) throw error;
      }
    }
    throw last;
  }
}
