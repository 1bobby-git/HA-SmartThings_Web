import { AdvancedSessionError } from "./authenticated-session.js";
import type { AdvancedPrefix } from "./endpoints.js";

const MISSING_ROUTE = new Set([404, 405, 501]);

/** The proxy has no such route: nothing was executed, so the next prefix is safe. */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof AdvancedSessionError && error.code === "advanced_http_error" &&
    typeof error.status === "number" && MISSING_ROUTE.has(error.status);
}

/**
 * Sends through each Advanced proxy prefix in order, moving on only when a
 * prefix has no such route. Any other failure, including a timeout whose
 * effect is unknown, stops at once so a write is never sent twice.
 */
export async function sendWithPrefixHop(
  prefixes: readonly AdvancedPrefix[],
  send: (prefix: AdvancedPrefix) => Promise<unknown>
): Promise<void> {
  let last: unknown = new AdvancedSessionError("advanced_request_unavailable", "commands");
  for (const prefix of prefixes) {
    try {
      await send(prefix);
      return;
    } catch (error) {
      last = error;
      if (!isMissingRoute(error)) throw error;
    }
  }
  throw last;
}
