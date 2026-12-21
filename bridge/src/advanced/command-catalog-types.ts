import type { AdvancedCapabilityArgumentDefinition } from "./types.js";

export const ADVANCED_COMMAND_CAPABILITY_ROLES = [
  "audionotification",
  "lock",
  "speechsynthesis",
  "vehiclebattery",
  "vehicledoorstate",
  "vehicleengine",
  "vehiclehvacremoteswitch"
] as const;

export type AdvancedCommandCapabilityRole = typeof ADVANCED_COMMAND_CAPABILITY_ROLES[number];

const COMMAND_CAPABILITY_ROLE_SET: ReadonlySet<string> = new Set(ADVANCED_COMMAND_CAPABILITY_ROLES);

export function isAdvancedCommandCapabilityRole(value: unknown): value is AdvancedCommandCapabilityRole {
  return typeof value === "string" && COMMAND_CAPABILITY_ROLE_SET.has(value);
}

/**
 * Role published with one catalog binding. The standard door `lock` capability is
 * matched on its exact raw id and gets its role only here: a semantic identifier
 * role would also land on every lock state and rename existing entities.
 */
export function commandCapabilityRole(
  rawCapability: string,
  semanticRole: string | undefined
): AdvancedCommandCapabilityRole | undefined {
  if (rawCapability === "lock") return "lock";
  return isAdvancedCommandCapabilityRole(semanticRole) ? semanticRole : undefined;
}

export interface AdvancedCommandDescriptor {
  component: string;
  componentRole?: string;
  capability: string;
  capabilityRole?: AdvancedCommandCapabilityRole;
  capabilityVersion: number;
  command: string;
  arguments: AdvancedCapabilityArgumentDefinition[];
  transport: "advanced";
  confirmation: "accepted_receipt" | "state";
  label: string;
  labelSource: "visible_web" | "capability" | "role" | "fallback";
}

export interface AdvancedCommandOmission {
  component: string;
  capability: string;
  command?: string;
  reason:
    | "definition_unavailable"
    | "dangerous_command"
    | "sensitive_argument"
    | "schema_invalid";
}
