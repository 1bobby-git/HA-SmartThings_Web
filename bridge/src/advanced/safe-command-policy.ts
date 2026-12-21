import type { AdvancedCommandDescriptor, AdvancedCommandOmission } from "./command-catalog-types.js";

type SafeAdvancedCommandReason = Extract<
  AdvancedCommandOmission["reason"],
  "dangerous_command" | "sensitive_argument"
>;

const LOCK_ACCESS_PATTERN = /(?:\b(?:un)?lock(?:ed|ing)?\b|\baccess\s*control\b|잠금|잠금해제|출입|현관문)/u;
const ENTRY_DEVICE_PATTERN = /(?:\bdoor\b|\bgarage\b|\bvalve\b|현관문|차고문|밸브|문\s*(?:열기|닫기|잠금|잠금해제))/u;
const ALARM_SIREN_FAMILY_PATTERN = /(?:\balarm\b|\bsiren\b|알람|사이렌)/u;
const SECURITY_FAMILY_PATTERN = /(?:\bsecurity\b|\balarm\b|\bsiren\b|보안|경비|알람|사이렌)/u;
const SECURITY_COMMAND_PATTERN = /(?:\barm\s*(?:away|stay)?\b|\bdisarm\b|\bpanic\b|\bon\b|무장|해제|비상)/u;
const OCF_POST_PATTERN = /(?:\bocf\b.*\bpost(?:\s*command)?\b|\bpost(?:\s*command)?\b.*\bocf\b|\bpostcommand\b.*\bocf\b|\bocf\b.*\bpostcommand\b)/u;
const NETWORK_AUDIO_PATTERN = /(?:\bnetwork\b.*\baudio\b|\baudio\b.*\bnetwork\b|\bnetwork\b.*\bspeaker\b|\bspeaker\b.*\bnetwork\b)/u;
const TOPOLOGY_PATTERN = /(?:\bgroup\b|\bmaster\b|\bchannel\b|\brole\b|\btopology\b)/u;
const AUDIO_GROUP_PATTERN = /(?:\baudio\s*group\b|\bset\s*group\s*master\b|\bgroup\s*master\b|\bnetwork\s*channel\s*role\b)/u;

const DOOR_CODE_CAPABILITY_PATTERN = /(?:^|\.)lock(?:codes?|credentials?|users?|schedules?)$/iu;

/**
 * Door-code management (PINs, fingerprints, lock users and their schedules), in
 * the standard or any vendor namespace. Takes the raw capability id, never the
 * published alias: aliases say nothing about what a capability does.
 */
export function isDoorCodeCapability(rawCapability: string): boolean {
  return DOOR_CODE_CAPABILITY_PATTERN.test(rawCapability);
}

export function safeAdvancedCommandReason(
  descriptor: AdvancedCommandDescriptor
): SafeAdvancedCommandReason | undefined {
  if (descriptor.arguments.some((argument) => argument.sensitive)) {
    return "sensitive_argument";
  }

  // The only lock exceptions: lock/unlock of the standard door `lock` capability
  // and of a connected car's own doors, matched only on the bridge-derived
  // capability role and the catalog's own descriptor shape. Their component and
  // capability names still run through every pattern below.
  const normalized = isDoorLockCommand(descriptor)
    ? normalizeTerms([descriptor.component, descriptor.componentRole, descriptor.capability])
    : normalizeDescriptor(descriptor);
  const capabilityRole = [descriptor.componentRole, descriptor.capabilityRole, descriptor.capability]
    .filter((value): value is string => typeof value === "string")
    .map(normalizeTerm)
    .join(" ");

  if (
    LOCK_ACCESS_PATTERN.test(normalized) ||
    ENTRY_DEVICE_PATTERN.test(normalized) ||
    ALARM_SIREN_FAMILY_PATTERN.test(capabilityRole) ||
    (SECURITY_FAMILY_PATTERN.test(normalized) && SECURITY_COMMAND_PATTERN.test(normalized)) ||
    OCF_POST_PATTERN.test(normalized) ||
    ((NETWORK_AUDIO_PATTERN.test(normalized) || AUDIO_GROUP_PATTERN.test(normalized)) &&
      TOPOLOGY_PATTERN.test(normalized))
  ) {
    return "dangerous_command";
  }

  return undefined;
}

const DOOR_LOCK_ROLES: ReadonlySet<string> = new Set(["lock", "vehicledoorstate"]);
const DOOR_LOCK_COMMANDS: ReadonlySet<string> = new Set(["lock", "unlock"]);

function isDoorLockCommand(descriptor: AdvancedCommandDescriptor): boolean {
  return (
    descriptor.capabilityRole !== undefined &&
    DOOR_LOCK_ROLES.has(descriptor.capabilityRole) &&
    DOOR_LOCK_COMMANDS.has(descriptor.command) &&
    descriptor.arguments.length === 0 &&
    descriptor.transport === "advanced" &&
    descriptor.confirmation === "accepted_receipt" &&
    descriptor.labelSource === "capability" &&
    descriptor.label === descriptor.command
  );
}

function normalizeDescriptor(descriptor: AdvancedCommandDescriptor): string {
  const values = [
    descriptor.component,
    descriptor.componentRole,
    descriptor.capability,
    descriptor.capabilityRole,
    descriptor.command,
    descriptor.label,
    ...descriptor.arguments.map((argument) => argument.name)
  ];
  return normalizeTerms(values);
}

function normalizeTerms(values: readonly unknown[]): string {
  return values
    .filter((value): value is string => typeof value === "string")
    .map(normalizeTerm)
    .join(" ");
}

function normalizeTerm(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_./:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
