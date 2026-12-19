const ADVANCED_API = "/advanced/cupcake-api/api";
const ADVANCED_CLIENT_V1 = "/advanced/cupcake-api/clientv1";
const ADVANCED_CLIENT_V3 = "/advanced/cupcake-api/clientv3";

export const ADVANCED_DEVICES_FIRST_PAGE_QUERY = new URLSearchParams({
  includeAllowedActions: "true",
  includeGroups: "true",
  includeHealth: "true",
  includeRestricted: "true",
  includeStatus: "true",
  includeUserDevices: "true"
});

export function ADVANCED_DEVICES_NEXT_PAGE_QUERY(page: number): URLSearchParams {
  if (!Number.isSafeInteger(page) || page < 0) throw new Error("invalid_device_page");
  return new URLSearchParams({
    includeAllowedActions: "true",
    includeGroups: "true",
    includeHealth: "true",
    includeStatus: "true",
    includeUserDevices: "true",
    isNext: "true",
    max: "200",
    page: String(page)
  });
}

/** Proxy prefixes that serve location modes and rules; writes try them in order. */
export type AdvancedPrefix = "api" | "clientv1";
const ADVANCED_PREFIXES: Record<AdvancedPrefix, string> = {
  api: ADVANCED_API,
  clientv1: ADVANCED_CLIENT_V1
};

export const advancedEndpoints = {
  locations: (): string => `${ADVANCED_API}/locations?allowed=true`,
  rooms: (locationId: string): string =>
    `${ADVANCED_API}/locations/${pathToken(locationId, "invalid_location_id")}/rooms`,
  devices: (query: URLSearchParams): string => `${ADVANCED_API}/devices?${query.toString()}`,
  deviceStatus: (deviceId: string): string => `${deviceBase(deviceId)}/status`,
  deviceHealth: (deviceId: string): string => `${deviceBase(deviceId)}/health`,
  devicePreferences: (deviceId: string): string => `${deviceBase(deviceId)}/preferences`,
  devicePreference: (deviceId: string, name: string): string =>
    `${deviceBase(deviceId)}/preferences/${pathToken(name, "invalid_preference_name")}`,
  // The Advanced web reads titled preference definitions with values from clientv1.
  deviceClientPreferences: (deviceId: string): string =>
    `${ADVANCED_CLIENT_V1}/devices/${pathToken(deviceId, "invalid_device_id")}/preferences`,
  deviceCommands: (deviceId: string): string => `${deviceBase(deviceId)}/commands`,
  deviceProfile: (profileId: string): string =>
    `${ADVANCED_API}/deviceprofiles/${pathToken(profileId, "invalid_profile_id")}`,
  capability: (capabilityId: string, version: number): string => {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error("invalid_capability_version");
    }
    return `${ADVANCED_API}/capabilities/${pathToken(
      capabilityId,
      "invalid_capability_id"
    )}/${version}`;
  },
  deviceHistory: (): string => `${ADVANCED_API}/history/devices`,
  rules: (): string => `${ADVANCED_API}/rules`,
  clientRules: (): string => `${ADVANCED_CLIENT_V1}/rules`,
  locationModes: (locationId: string): string =>
    `${ADVANCED_API}/locations/${pathToken(locationId, "invalid_location_id")}/modes`,
  locationCurrentMode: (locationId: string, prefix: AdvancedPrefix = "api"): string =>
    `${ADVANCED_PREFIXES[prefix]}/locations/${pathToken(locationId, "invalid_location_id")}/modes/current`,
  locationRules: (locationId: string): string =>
    `${ADVANCED_CLIENT_V1}/rules?locationId=${pathToken(locationId, "invalid_location_id")}`,
  ruleStatus: (ruleId: string, enabled: boolean, locationId: string, prefix: AdvancedPrefix): string =>
    `${ADVANCED_PREFIXES[prefix]}/rules/${pathToken(ruleId, "invalid_rule_id")}/status/${
      // The rules service accepts only lowercase verbs here (verified live).
      enabled ? "enable" : "disable"
    }?locationId=${pathToken(locationId, "invalid_location_id")}`,
  ruleExecute: (ruleId: string, locationId: string, prefix: AdvancedPrefix): string =>
    `${ADVANCED_PREFIXES[prefix]}/rules/execute/${pathToken(ruleId, "invalid_rule_id")}?locationId=${
      pathToken(locationId, "invalid_location_id")
    }`,
  location: (locationId: string): string =>
    `${ADVANCED_API}/locations/${pathToken(locationId, "invalid_location_id")}`,
  installedApps: (locationId: string): string =>
    `${ADVANCED_API}/installedapps?locationId=${pathToken(locationId, "invalid_location_id")}`,
  hubPing: (hubId: string, prefix: AdvancedPrefix): string =>
    `${ADVANCED_PREFIXES[prefix]}/hubdevices/${pathToken(hubId, "invalid_hub_id")}/util/ping`,
  hubZwaveRepair: (hubId: string, prefix: AdvancedPrefix): string =>
    `${ADVANCED_PREFIXES[prefix]}/hubdevices/${pathToken(hubId, "invalid_hub_id")}/zwave/repair/start`,
  hubReboot: (hubId: string, prefix: AdvancedPrefix): string =>
    `${ADVANCED_PREFIXES[prefix]}/hubdevices/${pathToken(hubId, "invalid_hub_id")}/util/reboot`,
  // Find (tag) positions served by the Advanced proxy; one device per request.
  findGeolocations: (deviceId: string): string =>
    `${ADVANCED_CLIENT_V1}/chaser/geolocations?deviceId=${pathToken(deviceId, "invalid_device_id")}`,
  scenes: (): string => `${ADVANCED_CLIENT_V3}/scenes`,
  hub: (hubId: string): string =>
    `${ADVANCED_API}/hubdevices/${pathToken(hubId, "invalid_hub_id")}`,
  hubDrivers: (hubId: string): string =>
    `${ADVANCED_API}/hubdevices/${pathToken(hubId, "invalid_hub_id")}/drivers`
} as const;

function deviceBase(deviceId: string): string {
  return `${ADVANCED_API}/devices/${pathToken(deviceId, "invalid_device_id")}`;
}

function pathToken(value: string, error: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(error);
  }
  return encodeURIComponent(value);
}
