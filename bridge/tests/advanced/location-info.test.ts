import { describe, expect, test } from "vitest";

import { AdvancedSessionError } from "../../src/advanced/authenticated-session.js";
import { parseInstalledApps, parseLocationInfo } from "../../src/advanced/location-info.js";

describe("location info", () => {
  test("keeps the location's own settings only", () => {
    expect(parseLocationInfo({ locationId: "raw-loc", name: "Home", countryCode: "KOR", timeZoneId: "Asia/Seoul",
      locale: "ko", temperatureScale: "C", latitude: 37.5, longitude: 127.0, regionRadius: 150,
      parent: { id: "raw-parent" }, backgroundImage: "x", allowed: ["w:locations"] })).toEqual({
      name: "Home", countryCode: "KOR", timeZoneId: "Asia/Seoul", locale: "ko", temperatureScale: "C",
      latitude: 37.5, longitude: 127, regionRadius: 150 });
    expect(parseLocationInfo({ name: "Home", latitude: 0, longitude: 0 })).toEqual({ name: "Home" });
    expect(() => parseLocationInfo({})).toThrow(AdvancedSessionError);
  });
});

describe("installed apps", () => {
  test("keeps names, kinds and dates and drops ids, owners and icons", () => {
    const page = parseInstalledApps({ items: [
      { installedAppId: "raw-app", appId: "raw", displayName: "Weather", installedAppType: "WEBHOOK_SMART_APP",
        installedAppStatus: "AUTHORIZED", classifications: ["AUTOMATION"], owner: { ownerId: "raw-owner" },
        iconImage: { url: "https://example.invalid/i.png" }, createdDate: "2024-01-02T03:04:05Z" },
      { displayName: "" }
    ], _links: { next: { href: "https://api.smartthings.com/installedapps?page=2" } } });
    expect(page).toEqual({ truncated: true, items: [{ displayName: "Weather", type: "WEBHOOK_SMART_APP",
      status: "AUTHORIZED", classifications: ["AUTOMATION"], createdDate: "2024-01-02T03:04:05.000Z" }] });
    expect(JSON.stringify(page)).not.toMatch(/raw|example/u);
    expect(parseInstalledApps({ items: [], _links: {} }).truncated).toBe(false);
    expect(() => parseInstalledApps([])).toThrow(AdvancedSessionError);
  });
});
