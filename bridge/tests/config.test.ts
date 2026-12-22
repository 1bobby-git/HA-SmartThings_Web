import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readBridgeConfig } from "../src/config.js";

describe("readBridgeConfig", () => {
  test("uses bounded defaults for server, heartbeat, and browser restarts", () => {
    expect(readBridgeConfig({})).toEqual({
      dataDir: "/data",
      host: "0.0.0.0",
      port: 8098,
      heartbeatIntervalMs: 10_000,
      browserMaxRestarts: 3,
      browserRetryDelayMs: 1_000,
      domFallbackEnabled: true,
      lightCommandBatchEnabled: false,
      commandConfirmationTimeoutMs: 30_000,
      statusRecheckEnabled: true,
      inventoryReconciliationIntervalMs: 21_600_000,
      debugProtocolLogging: false,
      keepSignedInEnabled: true,
      findGeolocationEnabled: true,
      findGeolocationIntervalMs: 300_000,
      locationAutomationEnabled: true,
      logLevel: "info"
    });
  });

  test("validates port, heartbeat interval, and restart count from env", () => {
    expect(
      readBridgeConfig({
        STW_DATA_DIR: "D:/bridge-data",
        STW_HOST: "127.0.0.1",
        STW_PORT: "18098",
        STW_HEARTBEAT_INTERVAL_MS: "5000",
        STW_BROWSER_MAX_RESTARTS: "2",
        STW_BROWSER_RETRY_DELAY_MS: "750",
        STW_DOM_FALLBACK_ENABLED: "false",
        STW_COMMAND_CONFIRMATION_TIMEOUT_SECONDS: "45",
        STW_STATUS_RECHECK_ENABLED: "false",
        STW_INVENTORY_RECONCILIATION_SECONDS: "7200",
        STW_DEBUG_PROTOCOL_LOGGING: "true"
      })
    ).toMatchObject({
      dataDir: "D:/bridge-data",
      host: "127.0.0.1",
      port: 18_098,
      heartbeatIntervalMs: 5_000,
      browserMaxRestarts: 2,
      browserRetryDelayMs: 750,
      domFallbackEnabled: false,
      commandConfirmationTimeoutMs: 45_000,
      statusRecheckEnabled: false,
      inventoryReconciliationIntervalMs: 7_200_000,
      debugProtocolLogging: true
    });

    for (const env of [
      { STW_PORT: "0" },
      { STW_PORT: "65536" },
      { STW_PORT: "not-a-port" },
      { STW_HEARTBEAT_INTERVAL_MS: "31000" },
      { STW_HEARTBEAT_INTERVAL_MS: "0" },
      { STW_BROWSER_MAX_RESTARTS: "-1" },
      { STW_BROWSER_MAX_RESTARTS: "1.5" },
      { STW_BROWSER_RETRY_DELAY_MS: "99" },
      { STW_BROWSER_RETRY_DELAY_MS: "10001" },
      { STW_DOM_FALLBACK_ENABLED: "yes" },
      { STW_LIGHT_COMMAND_BATCH_ENABLED: "yes" },
      { STW_COMMAND_CONFIRMATION_TIMEOUT_SECONDS: "0" },
      { STW_STATUS_RECHECK_ENABLED: "yes" },
      { STW_INVENTORY_RECONCILIATION_SECONDS: "60" },
      { STW_KEEP_SIGNED_IN_ENABLED: "yes" },
      { STW_FIND_GEOLOCATION_ENABLED: "yes" },
      { STW_FIND_GEOLOCATION_INTERVAL_SECONDS: "60" },
      { STW_FIND_GEOLOCATION_INTERVAL_SECONDS: "3601" },
      { STW_DEBUG_PROTOCOL_LOGGING: "yes" },
      { STW_LOG_LEVEL: "verbose" }
    ]) {
      expect(() => readBridgeConfig(env)).toThrow(/invalid bridge config/i);
    }
  });

  test("does not expose a SmartThings state polling interval", () => {
    expect(readBridgeConfig({ ADVANCED_POLL_SECONDS: "60" })).not.toHaveProperty(
      "advancedPollSeconds"
    );
    expect(readBridgeConfig({ STW_ADVANCED_POLL_SECONDS: "15" })).not.toHaveProperty(
      "advancedPollSeconds"
    );
  });

  test("reads advanced options from the Home Assistant add-on options file", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-options-"));
    const path = join(root, "options.json");
    writeFileSync(
      path,
      JSON.stringify({
        dom_fallback_enabled: false,
        command_confirmation_timeout: 45,
        status_recheck_enabled: false,
        inventory_reconciliation_interval: 7200,
        debug_protocol_logging: true,
        find_geolocation_enabled: false,
        find_geolocation_interval: 900,
        location_automation_enabled: false,
        log_level: "warning"
      })
    );
    try {
      expect(readBridgeConfig({}, path)).toMatchObject({
        domFallbackEnabled: false,
        commandConfirmationTimeoutMs: 45_000,
        statusRecheckEnabled: false,
        inventoryReconciliationIntervalMs: 7_200_000,
        debugProtocolLogging: true,
        findGeolocationEnabled: false,
        findGeolocationIntervalMs: 900_000,
        locationAutomationEnabled: false,
        logLevel: "warning"
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("preserves filesystem errors so startup logs expose the real cause", () => {
    const root = mkdtempSync(join(tmpdir(), "stw-options-error-"));
    const optionsPath = join(root, "options.json");
    mkdirSync(optionsPath);
    try {
      let caught: unknown;
      try {
        readBridgeConfig({}, optionsPath);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as NodeJS.ErrnoException).code).toBe("EISDIR");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Explicit opt-in; installs retain the working serial light transport.
test("batch light commands require an explicit true setting", () => {
  expect(readBridgeConfig({}).lightCommandBatchEnabled).toBe(false);
  expect(readBridgeConfig({ STW_LIGHT_COMMAND_BATCH_ENABLED: "true" }).lightCommandBatchEnabled).toBe(true);
});
