import { describe, expect, test, vi } from "vitest";

import { AdvancedSessionError } from "../../src/advanced/authenticated-session.js";
import { isMissingRoute, sendWithPrefixHop } from "../../src/advanced/prefix-hop.js";

describe("sendWithPrefixHop", () => {
  test("moves on only when a prefix has no such route", async () => {
    const send = vi.fn(async (prefix: string) => {
      if (prefix === "api") throw new AdvancedSessionError("advanced_http_error", "rule_write", 405);
    });
    await sendWithPrefixHop(["api", "clientv1"], send);
    expect(send.mock.calls.map((call) => call[0])).toEqual(["api", "clientv1"]);
  });

  test("stops at once on a timeout or a refusal, so a write is never repeated", async () => {
    for (const error of [new AdvancedSessionError("advanced_request_unavailable", "rule_write"),
      new AdvancedSessionError("advanced_http_error", "rule_write", 403), new Error("timeout")]) {
      const send = vi.fn(async () => { throw error; });
      await expect(sendWithPrefixHop(["api", "clientv1"], send)).rejects.toBe(error);
      expect(send).toHaveBeenCalledOnce();
    }
    expect(isMissingRoute(new AdvancedSessionError("advanced_http_error", "rule_write", 501))).toBe(true);
  });

  test("reports the last missing route when every prefix lacks it", async () => {
    const last = new AdvancedSessionError("advanced_http_error", "rule_write", 404);
    await expect(sendWithPrefixHop(["api", "clientv1"], async () => { throw last; })).rejects.toBe(last);
  });
});
