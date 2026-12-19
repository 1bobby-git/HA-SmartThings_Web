import type { AuthenticatedAdvancedSession } from "./authenticated-session.js";
import { advancedEndpoints, type AdvancedPrefix } from "./endpoints.js";
import { sendWithPrefixHop } from "./prefix-hop.js";

const PREFIXES: readonly AdvancedPrefix[] = ["api", "clientv1"];
const accept = (): true => true;

/**
 * Hub Ping and Reboot as the Advanced web's hub page sends them. A request
 * moves to the other proxy prefix only when the first has no such route, so
 * a reboot is never sent twice.
 */
export class HubActions {
  constructor(private readonly session: AuthenticatedAdvancedSession, private readonly now: () => number = Date.now) {}

  /** Round trip in milliseconds; throws when the hub does not answer. */
  async ping(hubId: string): Promise<number> {
    const started = this.now();
    await this.#each((prefix) => this.session.request({
      endpoint: "hub_action", method: "GET", path: advancedEndpoints.hubPing(hubId, prefix),
      timeoutMs: 15_000, keeperOnly: true
    }, accept));
    return Math.max(0, this.now() - started);
  }

  async reboot(hubId: string): Promise<void> {
    await this.#each((prefix) => this.session.request({
      endpoint: "hub_action", method: "POST", path: advancedEndpoints.hubReboot(hubId, prefix),
      body: { source: "SmartThings Web Bridge" }, timeoutMs: 15_000, allowEmptyResponse: true
    }, accept));
  }

  /** Starts a Z-Wave network repair; the hub runs it on its own. */
  async zwaveRepair(hubId: string): Promise<void> {
    await this.#each((prefix) => this.session.request({
      endpoint: "hub_action", method: "POST", path: advancedEndpoints.hubZwaveRepair(hubId, prefix),
      timeoutMs: 15_000, allowEmptyResponse: true
    }, accept));
  }

  #each(send: (prefix: AdvancedPrefix) => Promise<unknown>): Promise<void> {
    return sendWithPrefixHop(PREFIXES, send);
  }
}
