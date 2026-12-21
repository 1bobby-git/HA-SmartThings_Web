import { describe, expect, test } from "vitest";

import { AdvancedCommandCatalog, type CapabilityBinding } from "../../src/advanced/command-catalog.js";
import { parseCapabilityDefinition } from "../../src/advanced/capability-cache.js";
import { isDoorCodeCapability, safeAdvancedCommandReason } from "../../src/advanced/safe-command-policy.js";
import {
  commandCapabilityRole,
  type AdvancedCommandDescriptor
} from "../../src/advanced/command-catalog-types.js";

// Production bindings carry opaque aliases; only rawCapability is readable.
const COMPONENT = "identifier_6f1e2a";
const CAPABILITY = "identifier_9b3c4d";

function binding(rawCapability: string, role = commandCapabilityRole(rawCapability, undefined)): CapabilityBinding {
  return {
    deviceId: "dev_001",
    component: COMPONENT,
    componentRole: "main",
    capability: CAPABILITY,
    ...(role ? { capabilityRole: role } : {}),
    rawCapability,
    version: 1
  };
}

async function build(
  rawCapability: string,
  commands: Record<string, { arguments: unknown[] }>,
  value = binding(rawCapability)
) {
  const definition = parseCapabilityDefinition({ id: rawCapability, version: 1, attributes: {}, commands });
  const result = await new AdvancedCommandCatalog(async () => definition).build([value]);
  return {
    published: (result.commandsByDevice.get("dev_001") ?? []).map((command) =>
      `${command.capabilityRole ?? "-"}:${command.command}:${command.confirmation}`),
    omitted: result.omissions.map((omission) => `${omission.command ?? "*"}:${omission.reason}`),
    result
  };
}

const text = (name: string) => ({ name, schema: { type: "string", maxLength: 255 } });
const integer = (name: string) => ({ name, schema: { type: "integer", minimum: 0, maximum: 250 } });

describe("standard door lock through the command catalog", () => {
  test("publishes only lock and unlock, as receipt-only with the lock role", async () => {
    const { published, omitted, result } = await build("lock", {
      lock: { arguments: [] },
      unlock: { arguments: [] },
      unlatch: { arguments: [] },
      unlockWithTimeout: { arguments: [] }
    });
    expect(published).toEqual(["lock:lock:accepted_receipt", "lock:unlock:accepted_receipt"]);
    expect(omitted).toEqual(["unlatch:dangerous_command", "unlockWithTimeout:dangerous_command"]);
    const descriptor = result.commandsByDevice.get("dev_001")![0]!;
    expect(descriptor).toMatchObject({ component: COMPONENT, capability: CAPABILITY, arguments: [], label: "lock" });
  });

  test("an unlock-only lock publishes just unlock", async () => {
    const { published, omitted } = await build("lock", { unlock: { arguments: [] } });
    expect(published).toEqual(["lock:unlock:accepted_receipt"]);
    expect(omitted).toEqual([]);
  });

  test("the role comes only from the exact raw lock capability", () => {
    expect(commandCapabilityRole("lock", undefined)).toBe("lock");
    for (const raw of ["Lock", "lockCodes", "custom.lock", "samsungce.lock", "doorControl", "identifier_lock"]) {
      expect(commandCapabilityRole(raw, undefined)).toBeUndefined();
    }
    expect(commandCapabilityRole("speechSynthesis", "speechsynthesis")).toBe("speechsynthesis");
    expect(commandCapabilityRole("switch2", "switch2")).toBeUndefined();
  });

  test("a vendor lock capability without the role stays omitted", async () => {
    const { published, omitted } = await build("samsungce.doorLock", {
      lock: { arguments: [] },
      unlock: { arguments: [] }
    });
    expect(published).toEqual([]);
    expect(omitted).toEqual(["lock:dangerous_command", "unlock:dangerous_command"]);
  });

  test.each(["lockCodes", "lockCredentials", "lockUsers", "lockSchedules", "samsungce.lockCodes", "vendor.name.lockUsers"])(
    "omits every %s command although only the raw id tells what it is",
    async (rawCapability) => {
      const { published, omitted } = await build(rawCapability, {
        setCode: { arguments: [integer("codeSlot"), text("codePIN"), text("codeName")] },
        deleteCode: { arguments: [integer("codeSlot")] },
        nameSlot: { arguments: [integer("codeSlot"), text("codeName")] },
        reloadAllCodes: { arguments: [] },
        refresh: { arguments: [] }
      });
      expect(published).toEqual([]);
      expect(omitted).toEqual([
        "deleteCode:dangerous_command",
        "nameSlot:dangerous_command",
        "refresh:dangerous_command",
        "reloadAllCodes:dangerous_command",
        "setCode:dangerous_command"
      ]);
    }
  );

  test("door-code matching leaves other capabilities alone", () => {
    for (const raw of ["lock", "clockCodes", "lockCodesExtra", "blockUsers", "childLock", "switch", "samsungce.lamp"]) {
      expect(isDoorCodeCapability(raw)).toBe(false);
    }
  });

  test("an ordinary aliased switch is still published", async () => {
    const { published, omitted } = await build("switch", { on: { arguments: [] }, off: { arguments: [] } });
    expect(published).toEqual(["-:off:state", "-:on:state"]);
    expect(omitted).toEqual([]);
  });
});

describe("the standard door lock exception", () => {
  const door = (overrides: Partial<AdvancedCommandDescriptor> = {}): AdvancedCommandDescriptor => ({
    component: COMPONENT, componentRole: "main", capability: CAPABILITY, capabilityRole: "lock",
    capabilityVersion: 1, command: "lock", arguments: [], transport: "advanced",
    confirmation: "accepted_receipt", label: "lock", labelSource: "capability", ...overrides
  });

  test.each(["lock", "unlock"])("allows the catalog's own %s", (command) => {
    expect(safeAdvancedCommandReason(door({ command, label: command }))).toBeUndefined();
  });

  test.each([
    ["no capability role", { capabilityRole: undefined }],
    ["another role", { capabilityRole: "vehicleengine" as const }],
    ["an argument", { arguments: [{ name: "code", required: false, sensitive: false, schema: { type: "string" as const } }] }],
    ["state confirmation", { confirmation: "state" as const }],
    ["a visible web label", { label: "문 잠금", labelSource: "visible_web" as const }],
    ["a label that is not the command", { label: "lock all doors" }],
    ["a garage component role", { componentRole: "garage" }],
    ["a door component", { component: "front door" }],
    ["unlatch", { command: "unlatch", label: "unlatch" }],
    ["unlockWithTimeout", { command: "unlockWithTimeout", label: "unlockWithTimeout" }]
  ])("still blocks a lock command with %s", (_name, overrides) => {
    expect(safeAdvancedCommandReason(door(overrides as Partial<AdvancedCommandDescriptor>))).toBe("dangerous_command");
  });

  test("a sensitive argument is still reported as sensitive", () => {
    expect(safeAdvancedCommandReason(door({
      arguments: [{ name: "pin", required: true, sensitive: true, schema: { type: "string" } }]
    }))).toBe("sensitive_argument");
  });
});
