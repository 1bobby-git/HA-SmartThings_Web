import type { AdvancedCapabilityArgumentDefinition } from "./types.js";

export const ADVANCED_COMMAND_CAPABILITY_ROLES = [
  "audionotification",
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
