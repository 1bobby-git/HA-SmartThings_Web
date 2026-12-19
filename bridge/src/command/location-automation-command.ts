import type { ParsedRule } from "../advanced/location-automation.js";
import type { LocationAutomationPart } from "../state/location-automation-poller.js";
import type { LocationAutomationStore } from "../state/location-automation-store.js";

export type LocationAutomationOutcome = "confirmed" | "already_confirmed" | "accepted_unconfirmed";
export type LocationAutomationErrorCode =
  | "device_not_found"
  | "unsupported_command"
  | "command_confirmation_timeout"
  | "command_execution_failed";

export class LocationAutomationError extends Error {
  constructor(readonly code: LocationAutomationErrorCode) {
    super(code);
    this.name = "LocationAutomationError";
  }
}

export interface LocationAutomationCommandsOptions {
  store: LocationAutomationStore;
  writer: {
    changeMode(locationId: string, modeId: string): Promise<void>;
    setRuleStatus(ruleId: string, enabled: boolean, locationId: string): Promise<void>;
    executeRule(ruleId: string, locationId: string): Promise<void>;
  };
  reader: {
    currentMode(locationId: string): Promise<string>;
    rules(locationId: string): Promise<ParsedRule[]>;
  };
  rawLocationId: (alias: string) => string | undefined;
  onChanged: () => void;
  markDue: (locationAlias: string, part: LocationAutomationPart) => void;
  sleep?: (ms: number) => Promise<void>;
}

const CONFIRM_RETRY_MS = 1_500;

/**
 * Mode and rule actions. A write is confirmed only by reading the location's
 * modes/rules again; a rule run has no readable effect and stays unconfirmed.
 */
export class LocationAutomationCommands {
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: LocationAutomationCommandsOptions) {
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async setMode(locationAlias: string, modeAlias: string): Promise<LocationAutomationOutcome> {
    const { store } = this.options;
    const rawLocation = this.options.rawLocationId(locationAlias);
    const rawMode = store.rawModeId(locationAlias, modeAlias);
    if (!rawLocation || !rawMode) throw new LocationAutomationError("device_not_found");
    if (!store.canSetMode(locationAlias)) throw new LocationAutomationError("unsupported_command");
    if (store.currentModeId(locationAlias) === modeAlias) {
      // A cached match is not proof: read the location's mode once more.
      if (await this.#readMode(locationAlias, rawLocation) === modeAlias) return "already_confirmed";
    }
    await this.#write(() => this.options.writer.changeMode(rawLocation, rawMode));
    this.options.markDue(locationAlias, "current_mode");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await this.#sleep(CONFIRM_RETRY_MS);
      const current = await this.#readMode(locationAlias, rawLocation).catch(() => undefined);
      if (current === modeAlias) return "confirmed";
    }
    throw new LocationAutomationError("command_confirmation_timeout");
  }

  async setRuleEnabled(ruleAlias: string, enabled: boolean): Promise<LocationAutomationOutcome> {
    const rule = this.options.store.rule(ruleAlias);
    const rawLocation = rule ? this.options.rawLocationId(rule.locationId) : undefined;
    if (!rule || !rawLocation) throw new LocationAutomationError("device_not_found");
    if (rule.enabled === enabled) {
      if (await this.#readRuleEnabled(rule.locationId, rawLocation, ruleAlias) === enabled) return "already_confirmed";
    }
    await this.#write(() => this.options.writer.setRuleStatus(rule.rawId, enabled, rawLocation));
    this.options.markDue(rule.locationId, "rules");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await this.#sleep(CONFIRM_RETRY_MS);
      const current = await this.#readRuleEnabled(rule.locationId, rawLocation, ruleAlias).catch(() => undefined);
      if (current === enabled) return "confirmed";
    }
    throw new LocationAutomationError("command_confirmation_timeout");
  }

  async executeRule(ruleAlias: string): Promise<LocationAutomationOutcome> {
    const rule = this.options.store.rule(ruleAlias);
    const rawLocation = rule ? this.options.rawLocationId(rule.locationId) : undefined;
    if (!rule || !rawLocation) throw new LocationAutomationError("device_not_found");
    // A rule run is never retried: it may operate devices a second time.
    await this.#write(() => this.options.writer.executeRule(rule.rawId, rawLocation));
    this.options.markDue(rule.locationId, "rules");
    return "accepted_unconfirmed";
  }

  async #write(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch {
      throw new LocationAutomationError("command_execution_failed");
    }
  }

  async #readMode(locationAlias: string, rawLocation: string): Promise<string | null | undefined> {
    const raw = await this.options.reader.currentMode(rawLocation);
    if (this.options.store.observeCurrentMode(locationAlias, raw)) this.options.onChanged();
    return this.options.store.currentModeId(locationAlias);
  }

  async #readRuleEnabled(locationAlias: string, rawLocation: string, ruleAlias: string): Promise<boolean | undefined> {
    const rules = await this.options.reader.rules(rawLocation);
    if (this.options.store.observeRules(locationAlias, rules)) this.options.onChanged();
    return this.options.store.rule(ruleAlias)?.enabled;
  }
}
