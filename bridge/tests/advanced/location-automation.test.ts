import { describe, expect, test, vi } from "vitest";

import { AdvancedSessionError, type AdvancedRequest } from "../../src/advanced/authenticated-session.js";
import { advancedEndpoints } from "../../src/advanced/endpoints.js";
import { parseCurrentMode, parseLocationModes, parseRules } from "../../src/advanced/location-automation.js";
import { LocationAutomationWriter } from "../../src/advanced/location-automation-writer.js";

describe("location automation parsers", () => {
  test("keeps only mode id, name and label and reads the write permission", () => {
    expect(parseLocationModes({ items: [
      { id: "mode-away", name: "Away", label: "외출", allowed: ["r:modes", "w:modes"], lastModified: 1 },
      { id: "mode-home", name: "Home", label: "귀가" },
      { id: "mode-home", name: "dup", label: "dup" },
      { id: "bad id with spaces", name: "x", label: "x" }
    ] })).toEqual({ canSet: true, items: [
      { rawId: "mode-away", name: "Away", label: "외출" },
      { rawId: "mode-home", name: "Home", label: "귀가" }
    ] });
    expect(parseCurrentMode({ id: "mode-home", label: "귀가" })).toBe("mode-home");
    expect(() => parseCurrentMode({})).toThrow(AdvancedSessionError);
  });

  test("drops hidden rules, actions and owners", () => {
    const rules = parseRules({ items: [
      { id: "rule-1", name: "현관 조명", status: "Enabled", executionLocation: "Local",
        actions: [{ command: { devices: ["secret"] } }], ownerId: "owner", dateUpdated: 1_700_000_000_000 },
      { id: "rule-2", name: "숨김", status: "Enabled", meta: { hidden: true } },
      { id: "rule-3", name: "꺼진 규칙", status: "Disabled" },
      { id: "rule-4", name: "이상한 상태", status: "Paused" }
    ] });
    expect(rules.map((rule) => [rule.rawId, rule.enabled, rule.executionLocation])).toEqual([
      ["rule-1", true, "Local"], ["rule-3", false, undefined]
    ]);
    expect(JSON.stringify(rules)).not.toContain("secret");
    expect(JSON.stringify(rules)).not.toContain("owner");
    expect(() => parseRules({ items: "x" })).toThrow(AdvancedSessionError);
  });

  test("builds encoded Advanced paths", () => {
    expect(advancedEndpoints.locationCurrentMode("loc-1")).toBe("/advanced/cupcake-api/api/locations/loc-1/modes/current");
    expect(advancedEndpoints.ruleStatus("rule-1", false, "loc-1", "clientv1"))
      .toBe("/advanced/cupcake-api/clientv1/rules/rule-1/status/Disabled?locationId=loc-1");
    expect(advancedEndpoints.ruleExecute("rule-1", "loc-1", "clientv1"))
      .toBe("/advanced/cupcake-api/clientv1/rules/execute/rule-1?locationId=loc-1");
    expect(advancedEndpoints.ruleExecute("a/b", "loc-1", "clientv1")).toContain("/rules/execute/a%2Fb?");
    expect(() => advancedEndpoints.ruleExecute("", "loc-1", "clientv1")).toThrow();
  });
});

describe("LocationAutomationWriter", () => {
  const httpError = (status: number) => new AdvancedSessionError("advanced_http_error", "rule_write", status);

  test("moves a mode PUT to the next prefix only on a missing route", async () => {
    const calls: AdvancedRequest[] = [];
    const request = vi.fn(async (input: AdvancedRequest) => {
      calls.push(input);
      if (calls.length === 1) throw httpError(404);
      return true;
    });
    await new LocationAutomationWriter({ request } as never).changeMode("loc-1", "mode-away");
    expect(calls.map((call) => [call.method, call.path, call.allowEmptyResponse])).toEqual([
      ["PUT", "/advanced/cupcake-api/api/locations/loc-1/modes/current", true],
      ["PUT", "/advanced/cupcake-api/clientv1/locations/loc-1/modes/current", true]
    ]);
    expect(calls[0]!.body).toEqual({ modeId: "mode-away" });
  });

  test("does not hop on other errors and never repeats a rule run", async () => {
    const forbidden = vi.fn(async () => { throw httpError(403); });
    await expect(new LocationAutomationWriter({ request: forbidden } as never).setRuleStatus("rule-1", true, "loc-1"))
      .rejects.toMatchObject({ status: 403 });
    expect(forbidden).toHaveBeenCalledOnce();
    const missing = vi.fn(async (_input: AdvancedRequest): Promise<unknown> => { throw httpError(404); });
    await expect(new LocationAutomationWriter({ request: missing } as never).executeRule("rule-1", "loc-1"))
      .rejects.toMatchObject({ status: 404 });
    expect(missing).toHaveBeenCalledOnce();
    expect(missing.mock.calls[0]![0]).toMatchObject({ method: "POST", endpoint: "rule_write" });
  });
});
