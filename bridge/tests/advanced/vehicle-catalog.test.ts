import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { AdvancedCommandCatalog, type CapabilityBinding } from "../../src/advanced/command-catalog.js";
import { parseCapabilityDefinition, validateCommandArguments } from "../../src/advanced/capability-cache.js";
import { safeAdvancedCommandReason } from "../../src/advanced/safe-command-policy.js";
import {
  isAdvancedCommandCapabilityRole,
  type AdvancedCommandCapabilityRole,
  type AdvancedCommandDescriptor
} from "../../src/advanced/command-catalog-types.js";

// Verbatim public capability definitions captured read-only from the Advanced web.
// No connected vehicle was available: receipts and live states are not captured.
const fixture = JSON.parse(readFileSync(
  "custom_components/smartthings_web/tests/fixtures/vehicle-capabilities.json", "utf8"
)) as { definitions: unknown[] };
const definitions = fixture.definitions.map(parseCapabilityDefinition);

function binding(rawCapability: string): CapabilityBinding {
  const role = rawCapability.toLowerCase();
  return {
    deviceId: "dev_001",
    component: "identifier_main",
    componentRole: "main",
    capability: `identifier_${role}`,
    ...(isAdvancedCommandCapabilityRole(role) ? { capabilityRole: role as AdvancedCommandCapabilityRole } : {}),
    rawCapability,
    version: 1
  };
}

async function buildAll() {
  const catalog = new AdvancedCommandCatalog(async (id, version) => {
    const found = definitions.find((definition) => definition.id === id && definition.version === version);
    if (!found) throw new Error("missing_fixture_definition");
    return found;
  });
  return catalog.build(definitions.map((definition) => binding(definition.id)));
}

function commandsOf(commands: readonly AdvancedCommandDescriptor[] | undefined) {
  return (commands ?? []).map((command) =>
    `${command.capabilityRole ?? "-"}:${command.command}:${command.confirmation}:${command.arguments.length}`);
}

describe("Connected vehicle capabilities through the command catalog", () => {
  test("catalogs startEngine, stopEngine, charge, stop and hvac on/off as receipt-only with vehicle roles", async () => {
    const result = await buildAll();
    expect(commandsOf(result.commandsByDevice.get("dev_001"))).toEqual([
      "vehiclebattery:charge:accepted_receipt:0",
      "vehiclebattery:stop:accepted_receipt:0",
      "vehicleengine:startEngine:accepted_receipt:0",
      "vehicleengine:stopEngine:accepted_receipt:0",
      "vehiclehvacremoteswitch:off:accepted_receipt:0",
      "vehiclehvacremoteswitch:on:accepted_receipt:1"
    ]);
  });

  test("omits vehicleDoorState lock and unlock as dangerous_command and nothing else", async () => {
    const result = await buildAll();
    expect(result.omissions).toEqual([
      { component: "identifier_main", capability: "identifier_vehicledoorstate", command: "lock", reason: "dangerous_command" },
      { component: "identifier_main", capability: "identifier_vehicledoorstate", command: "unlock", reason: "dangerous_command" }
    ]);
  });

  test("publishes the bounded hvacRemote schema without titles", async () => {
    const result = await buildAll();
    const on = result.commandsByDevice.get("dev_001")!.find((command) => command.command === "on")!;
    expect(on.arguments).toEqual([{
      name: "hvacRemote",
      required: true,
      sensitive: false,
      schema: {
        type: "object",
        additionalProperties: false,
        required: [],
        properties: {
          ignitionDuration: { type: "integer", minimum: 0, maximum: 100 },
          temperature: {
            type: "object",
            additionalProperties: false,
            required: ["value", "unit"],
            properties: {
              value: { type: "number", minimum: -460, maximum: 10000 },
              unit: { type: "string", enum: ["F", "C"] }
            }
          },
          defog: { type: "string", enum: ["on", "off"] }
        }
      }
    }]);
    expect(JSON.stringify(on)).not.toMatch(/"title"|HvacRemoteMap|PositiveInteger/u);
  });

  test("state-only vehicle capabilities publish no commands", async () => {
    const result = await buildAll();
    const roles = new Set(result.commandsByDevice.get("dev_001")!.map((command) => command.capabilityRole));
    expect([...roles].sort()).toEqual(["vehiclebattery", "vehicleengine", "vehiclehvacremoteswitch"]);
  });

  test("the generic on/off of other capabilities stays state-confirmed and gets no object argument", async () => {
    const definition = parseCapabilityDefinition({
      id: "switch", version: 1, attributes: {}, commands: {
        on: { arguments: [{ name: "hvacRemote", schema: { type: "object", properties: { defog: { type: "string", enum: ["on"] } } } }] },
        off: { arguments: [] }
      }
    });
    const result = await new AdvancedCommandCatalog(async () => definition).build([binding("switch")]);
    expect(commandsOf(result.commandsByDevice.get("dev_001"))).toEqual(["-:off:state:0"]);
    expect(result.omissions).toEqual([
      { component: "identifier_main", capability: "identifier_switch", command: "on", reason: "schema_invalid" }
    ]);
  });

  test("validates hvacRemote values against the raw definition", () => {
    const hvac = definitions.find((definition) => definition.id === "vehicleHvacRemoteSwitch")!;
    const full = { ignitionDuration: 10, temperature: { value: 22, unit: "C" }, defog: "off" };
    expect(validateCommandArguments(hvac, "on", [full])).toEqual([full]);
    expect(validateCommandArguments(hvac, "on", [{ temperature: { value: 72, unit: "F" } }])).toHaveLength(1);
    expect(validateCommandArguments(hvac, "off", [])).toEqual([]);
    for (const invalid of [
      { ignitionDuration: 1.5 },
      { ignitionDuration: 101 },
      { temperature: { value: 22 } },
      { temperature: { value: 22, unit: "K" } },
      { defog: "auto" },
      { extra: true },
      "on"
    ]) {
      expect(() => validateCommandArguments(hvac, "on", [invalid])).toThrow("argument_type_invalid");
    }
    expect(() => validateCommandArguments(hvac, "on", [])).toThrow("missing_argument");
  });

  test("the policy allows engine, charging and HVAC commands and blocks door lock", () => {
    const base: AdvancedCommandDescriptor = {
      component: "identifier_main", capability: "identifier_vehicle", capabilityVersion: 1, command: "startEngine",
      arguments: [], transport: "advanced", confirmation: "accepted_receipt", label: "startEngine", labelSource: "capability"
    };
    for (const command of ["startEngine", "stopEngine", "charge", "stop", "on", "off"]) {
      expect(safeAdvancedCommandReason({ ...base, command })).toBeUndefined();
    }
    for (const command of ["lock", "unlock"]) {
      expect(safeAdvancedCommandReason({ ...base, command, capabilityRole: "vehicledoorstate" })).toBe("dangerous_command");
    }
  });
});
