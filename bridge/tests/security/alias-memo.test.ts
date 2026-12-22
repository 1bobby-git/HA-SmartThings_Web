import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { IdentifierAliasMemo } from "../../src/security/alias-memo.js";
import { SqliteAliasStore } from "../../src/security/alias-store.js";

describe("IdentifierAliasMemo", () => {
  test("returns exactly the alias that the store computes, single and double", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-alias-memo-"));
    const store = new SqliteAliasStore(join(root, "bridge.sqlite"), "unit-secret");
    try {
      const single = (value: string) => store.alias("identifier", value);
      const double = (value: string) => single(single(value));
      const singleMemo = new IdentifierAliasMemo(single);
      const doubleMemo = new IdentifierAliasMemo(double);
      const values = [
        "main", "switch", "samsungce.ovenOperatingState", "partyvoice23922.vtempset", "cooler-01",
        single("main"), "한글 이름", "", "a".repeat(200), "8d1c4b1e-0000-4000-8000-1234567890ab"
      ];
      for (let round = 0; round < 2; round += 1) {
        for (const value of values) {
          expect(singleMemo.get(value)).toBe(single(value));
          expect(doubleMemo.get(value)).toBe(double(value));
        }
      }
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("computes a catalog name once", () => {
    const compute = vi.fn((value: string) => `identifier_${value}`);
    const memo = new IdentifierAliasMemo(compute);
    for (let index = 0; index < 100; index += 1) memo.get("temperatureMeasurement");
    expect(compute).toHaveBeenCalledOnce();
  });

  test.each([
    "8d1c4b1e-0000-4000-8000-1234567890ab",
    "device:8d1c4b1e-0000-4000-8000-1234567890ab",
    "AABBCCDDEEFF",
    "A0B1C2D3E4F5061728",
    "serial-20261220",
    "person@example.com",
    "거실 센서"
  ])("never keeps a value that could be a raw identifier: %s", (value) => {
    const compute = vi.fn(() => "identifier_000000000000");
    const memo = new IdentifierAliasMemo(compute);
    memo.get(value);
    memo.get(value);
    expect(compute).toHaveBeenCalledTimes(2);
    expect(memo.size).toBe(0);
  });

  test("stays bounded and drops the oldest name first", () => {
    const compute = vi.fn((value: string) => value);
    const memo = new IdentifierAliasMemo(compute, 2);
    memo.get("one");
    memo.get("two");
    memo.get("three");
    expect(memo.size).toBe(2);
    memo.get("three");
    memo.get("two");
    expect(compute).toHaveBeenCalledTimes(3);
    memo.get("one");
    expect(compute).toHaveBeenCalledTimes(4);
    expect(memo.size).toBe(2);
  });
});
