import type { ParsedLocationModes, ParsedRule } from "../advanced/location-automation.js";

export interface BridgeLocationMode {
  id: string;
  name: string;
  label: string;
}

export interface BridgeRule {
  id: string;
  name: string;
  enabled: boolean;
  executionLocation?: "Local" | "Cloud";
  updatedAt: string | null;
  executedAt: string | null;
}

export interface BridgeLocationAutomation {
  locationId: string;
  modes?: { items: BridgeLocationMode[]; currentModeId: string | null; canSet: boolean };
  rules?: { items: BridgeRule[] };
}

interface LocationEntry {
  modes?: { items: BridgeLocationMode[]; canSet: boolean };
  currentModeId?: string | null;
  rules?: BridgeRule[];
}

/**
 * In-memory location modes and rules. Published ids are identifier_ aliases;
 * raw SmartThings ids stay in private maps and are never persisted or logged.
 */
export class LocationAutomationStore {
  readonly #entries = new Map<string, LocationEntry>();
  readonly #rawModes = new Map<string, Map<string, string>>();
  readonly #rawRules = new Map<string, { rawId: string; locationId: string }>();

  constructor(private readonly alias: (rawIdentifier: string) => string) {}

  observeModes(locationId: string, parsed: ParsedLocationModes): boolean {
    const entry = this.#entry(locationId);
    const raw = new Map<string, string>();
    const items = parsed.items.map((mode) => {
      const id = this.alias(mode.rawId);
      raw.set(id, mode.rawId);
      return { id, name: mode.name, label: mode.label };
    });
    this.#rawModes.set(locationId, raw);
    const next = { items, canSet: parsed.canSet };
    if (JSON.stringify(entry.modes) === JSON.stringify(next)) return false;
    entry.modes = next;
    return true;
  }

  observeCurrentMode(locationId: string, rawModeId: string): boolean {
    const entry = this.#entry(locationId);
    const next = this.alias(rawModeId);
    if (entry.currentModeId === next) return false;
    entry.currentModeId = next;
    return true;
  }

  /** True when the current mode is not among the known modes (re-read the list). */
  currentModeUnknown(locationId: string): boolean {
    const entry = this.#entries.get(locationId);
    if (!entry?.currentModeId) return false;
    return !(entry.modes?.items ?? []).some((mode) => mode.id === entry.currentModeId);
  }

  observeRules(locationId: string, parsed: readonly ParsedRule[]): boolean {
    const entry = this.#entry(locationId);
    for (const [id, item] of [...this.#rawRules.entries()]) {
      if (item.locationId === locationId) this.#rawRules.delete(id);
    }
    const items = parsed.map((rule) => {
      const id = this.alias(rule.rawId);
      this.#rawRules.set(id, { rawId: rule.rawId, locationId });
      return {
        id,
        name: rule.name,
        enabled: rule.enabled,
        ...(rule.executionLocation ? { executionLocation: rule.executionLocation } : {}),
        updatedAt: rule.updatedAt,
        executedAt: rule.executedAt
      };
    }).sort((left, right) => left.id.localeCompare(right.id));
    if (JSON.stringify(entry.rules) === JSON.stringify(items)) return false;
    entry.rules = items;
    return true;
  }

  rawModeId(locationId: string, modeId: string): string | undefined {
    return this.#rawModes.get(locationId)?.get(modeId);
  }

  canSetMode(locationId: string): boolean {
    return this.#entries.get(locationId)?.modes?.canSet === true;
  }

  currentModeId(locationId: string): string | null | undefined {
    return this.#entries.get(locationId)?.currentModeId;
  }

  rule(ruleId: string): { rawId: string; locationId: string; enabled: boolean } | undefined {
    const raw = this.#rawRules.get(ruleId);
    if (!raw) return undefined;
    const rule = this.#entries.get(raw.locationId)?.rules?.find((item) => item.id === ruleId);
    return rule ? { ...raw, enabled: rule.enabled } : undefined;
  }

  prune(activeLocationIds: readonly string[]): boolean {
    const active = new Set(activeLocationIds);
    let changed = false;
    for (const locationId of [...this.#entries.keys()]) {
      if (active.has(locationId)) continue;
      this.#entries.delete(locationId);
      this.#rawModes.delete(locationId);
      changed = true;
    }
    for (const [id, item] of [...this.#rawRules.entries()]) {
      if (!active.has(item.locationId)) this.#rawRules.delete(id);
    }
    return changed;
  }

  reset(): void {
    this.#entries.clear();
    this.#rawModes.clear();
    this.#rawRules.clear();
  }

  snapshot(): BridgeLocationAutomation[] {
    return [...this.#entries.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([locationId, entry]) => ({
        locationId,
        ...(entry.modes
          ? {
              modes: {
                items: entry.modes.items.map((mode) => ({ ...mode })),
                currentModeId: entry.currentModeId ?? null,
                canSet: entry.modes.canSet
              }
            }
          : {}),
        ...(entry.rules ? { rules: { items: entry.rules.map((rule) => ({ ...rule })) } } : {})
      }));
  }

  #entry(locationId: string): LocationEntry {
    let entry = this.#entries.get(locationId);
    if (!entry) {
      entry = {};
      this.#entries.set(locationId, entry);
    }
    return entry;
  }
}
