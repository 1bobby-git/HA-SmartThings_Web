import { describe, expect, test, vi } from "vitest";

import { AdvancedSessionError } from "../../src/advanced/authenticated-session.js";
import { LocationAutomationCommands, LocationAutomationError } from "../../src/command/location-automation-command.js";
import { LocationAutomationPoller } from "../../src/state/location-automation-poller.js";
import { LocationAutomationStore } from "../../src/state/location-automation-store.js";

const alias = (raw: string) => `identifier_${raw.replace(/[^A-Za-z0-9]/gu, "")}`;
const modes = { canSet: true, items: [
  { rawId: "mode-away", name: "Away", label: "외출" },
  { rawId: "mode-home", name: "Home", label: "귀가" }
] };
const rule = (enabled: boolean) => ({ rawId: "rule-1", name: "현관", enabled, updatedAt: null, executedAt: null });

describe("LocationAutomationStore", () => {
  test("publishes aliases only and reports changes", () => {
    const store = new LocationAutomationStore(alias);
    expect(store.observeModes("loc_001", modes)).toBe(true);
    expect(store.observeModes("loc_001", modes)).toBe(false);
    expect(store.observeCurrentMode("loc_001", "mode-home")).toBe(true);
    expect(store.observeRules("loc_001", [rule(true)])).toBe(true);
    const text = JSON.stringify(store.snapshot());
    expect(text).not.toContain("mode-home");
    expect(text).not.toContain("rule-1");
    expect(store.snapshot()[0]).toMatchObject({ locationId: "loc_001",
      modes: { currentModeId: "identifier_modehome", canSet: true }, rules: { items: [{ id: "identifier_rule1", enabled: true }] } });
    expect(store.rawModeId("loc_001", "identifier_modeaway")).toBe("mode-away");
    expect(store.rule("identifier_rule1")).toEqual({ rawId: "rule-1", locationId: "loc_001", enabled: true });
    expect(store.prune([])).toBe(true);
    expect(store.snapshot()).toEqual([]);
    expect(store.rule("identifier_rule1")).toBeUndefined();
  });
});

describe("LocationAutomationPoller", () => {
  test("reads one part per tick and pauses on authentication failure", async () => {
    let now = 0;
    const read = vi.fn(async (_location: string, _part: string) => true);
    const onChanged = vi.fn();
    const poller = new LocationAutomationPoller({ enabled: true, locations: () => ["loc_001"], read, onChanged,
      canRun: () => true, now: () => now });
    await poller.tick();
    await poller.tick();
    await poller.tick();
    await poller.tick();
    expect(read.mock.calls.map((call) => call[1])).toEqual(["modes", "current_mode", "rules"]);
    expect(onChanged).toHaveBeenCalledTimes(3);
    now = 60_000;
    await poller.tick();
    expect(read).toHaveBeenLastCalledWith("loc_001", "current_mode");
    read.mockRejectedValueOnce(new AdvancedSessionError("advanced_http_error", "location_modes", 401));
    poller.markDue("loc_001", "rules");
    await poller.tick();
    const calls = read.mock.calls.length;
    now += 10 * 60_000;
    await poller.tick();
    expect(read.mock.calls.length).toBe(calls);
  });

  test("does nothing when disabled or not allowed", async () => {
    const read = vi.fn(async () => true);
    await new LocationAutomationPoller({ enabled: false, locations: () => ["loc_001"], read, onChanged: () => {},
      canRun: () => true }).tick();
    await new LocationAutomationPoller({ enabled: true, locations: () => ["loc_001"], read, onChanged: () => {},
      canRun: () => false }).tick();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("LocationAutomationCommands", () => {
  const setup = () => {
    const store = new LocationAutomationStore(alias);
    store.observeModes("loc_001", modes);
    store.observeCurrentMode("loc_001", "mode-home");
    store.observeRules("loc_001", [rule(true)]);
    const writer = { changeMode: vi.fn(async () => {}), setRuleStatus: vi.fn(async () => {}), executeRule: vi.fn(async () => {}) };
    const reader = { currentMode: vi.fn(async () => "mode-away"), rules: vi.fn(async () => [rule(false)]) };
    const markDue = vi.fn();
    const onChanged = vi.fn();
    const commands = new LocationAutomationCommands({ store, writer, reader,
      rawLocationId: (value) => value === "loc_001" ? "raw-loc" : undefined, onChanged, markDue, sleep: async () => {} });
    return { store, writer, reader, markDue, onChanged, commands };
  };

  test("changes a mode with raw ids and confirms it by reading again", async () => {
    const { writer, commands, onChanged, markDue } = setup();
    await expect(commands.setMode("loc_001", "identifier_modeaway")).resolves.toBe("confirmed");
    expect(writer.changeMode).toHaveBeenCalledWith("raw-loc", "mode-away");
    expect(onChanged).toHaveBeenCalled();
    expect(markDue).toHaveBeenCalledWith("loc_001", "current_mode");
  });

  test("confirms an unchanged mode without writing, and times out when the read disagrees", async () => {
    const { writer, reader, commands } = setup();
    reader.currentMode.mockResolvedValue("mode-home");
    await expect(commands.setMode("loc_001", "identifier_modehome")).resolves.toBe("already_confirmed");
    expect(writer.changeMode).not.toHaveBeenCalled();
    await expect(commands.setMode("loc_001", "identifier_modeaway")).rejects.toMatchObject({ code: "command_confirmation_timeout" });
    expect(reader.currentMode).toHaveBeenCalledTimes(3);
    await expect(commands.setMode("loc_001", "identifier_unknown")).rejects.toBeInstanceOf(LocationAutomationError);
  });

  test("toggles a rule and confirms it; a run is sent once and stays unconfirmed", async () => {
    const { writer, commands } = setup();
    await expect(commands.setRuleEnabled("identifier_rule1", false)).resolves.toBe("confirmed");
    expect(writer.setRuleStatus).toHaveBeenCalledWith("rule-1", false, "raw-loc");
    writer.executeRule.mockRejectedValueOnce(new Error("boom"));
    await expect(commands.executeRule("identifier_rule1")).rejects.toMatchObject({ code: "command_execution_failed" });
    await expect(commands.executeRule("identifier_rule1")).resolves.toBe("accepted_unconfirmed");
    expect(writer.executeRule).toHaveBeenCalledTimes(2);
  });

  test("refuses to change a mode when the location does not allow it", async () => {
    const { store, commands, writer } = setup();
    store.observeModes("loc_001", { ...modes, canSet: false });
    await expect(commands.setMode("loc_001", "identifier_modeaway")).rejects.toMatchObject({ code: "unsupported_command" });
    expect(writer.changeMode).not.toHaveBeenCalled();
  });
});
