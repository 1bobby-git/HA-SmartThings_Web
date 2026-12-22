import { readFileSync } from "node:fs";

import { BRIDGE_LOG_LEVELS, type BridgeLogLevel } from "./logging.js";

export interface BridgeConfig {
  dataDir: string;
  host: string;
  port: number;
  heartbeatIntervalMs: number;
  browserMaxRestarts: number;
  browserRetryDelayMs?: number;
  domFallbackEnabled?: boolean;
  lightCommandBatchEnabled?: boolean;
  commandConfirmationTimeoutMs?: number;
  statusRecheckEnabled?: boolean;
  inventoryReconciliationIntervalMs?: number;
  debugProtocolLogging?: boolean;
  keepSignedInEnabled?: boolean;
  findGeolocationEnabled?: boolean;
  findGeolocationIntervalMs?: number;
  locationAutomationEnabled?: boolean;
  logLevel?: BridgeLogLevel;
}

export function readBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
  optionsPath = env.STW_OPTIONS_PATH ?? "/data/options.json"
): BridgeConfig {
  const options = readAddonOptions(optionsPath);
  return {
    dataDir: env.STW_DATA_DIR ?? "/data",
    host: env.STW_HOST ?? "0.0.0.0",
    port: parsePort(env.STW_PORT ?? "8098"),
    heartbeatIntervalMs: parseHeartbeatInterval(env.STW_HEARTBEAT_INTERVAL_MS ?? "10000"),
    browserMaxRestarts: parseRestartCount(env.STW_BROWSER_MAX_RESTARTS ?? "3"),
    browserRetryDelayMs: parseRetryDelay(env.STW_BROWSER_RETRY_DELAY_MS ?? "1000"),
    domFallbackEnabled: parseBoolean(
      env.STW_DOM_FALLBACK_ENABLED ?? String(options.dom_fallback_enabled ?? true),
      "STW_DOM_FALLBACK_ENABLED"
    ),
    lightCommandBatchEnabled: parseBoolean(
      env.STW_LIGHT_COMMAND_BATCH_ENABLED ?? String(options.light_command_batch_enabled ?? false),
      "STW_LIGHT_COMMAND_BATCH_ENABLED"
    ),
    commandConfirmationTimeoutMs:
      parseBoundedSeconds(
        env.STW_COMMAND_CONFIRMATION_TIMEOUT_SECONDS ??
          String(options.command_confirmation_timeout ?? 30),
        "STW_COMMAND_CONFIRMATION_TIMEOUT_SECONDS",
        1,
        120
      ) * 1_000,
    statusRecheckEnabled: parseBoolean(
      env.STW_STATUS_RECHECK_ENABLED ?? String(options.status_recheck_enabled ?? true),
      "STW_STATUS_RECHECK_ENABLED"
    ),
    inventoryReconciliationIntervalMs:
      parseBoundedSeconds(
        env.STW_INVENTORY_RECONCILIATION_SECONDS ??
          String(options.inventory_reconciliation_interval ?? 21_600),
        "STW_INVENTORY_RECONCILIATION_SECONDS",
        900,
        604_800
      ) * 1_000,
    keepSignedInEnabled: parseBoolean(
      env.STW_KEEP_SIGNED_IN_ENABLED ?? String(options.keep_signed_in_enabled ?? true),
      "STW_KEEP_SIGNED_IN_ENABLED"
    ),
    findGeolocationEnabled: parseBoolean(
      env.STW_FIND_GEOLOCATION_ENABLED ?? String(options.find_geolocation_enabled ?? true),
      "STW_FIND_GEOLOCATION_ENABLED"
    ),
    findGeolocationIntervalMs:
      parseBoundedSeconds(
        env.STW_FIND_GEOLOCATION_INTERVAL_SECONDS ??
          String(options.find_geolocation_interval ?? 300),
        "STW_FIND_GEOLOCATION_INTERVAL_SECONDS",
        120,
        3_600
      ) * 1_000,
    locationAutomationEnabled: parseBoolean(
      env.STW_LOCATION_AUTOMATION_ENABLED ?? String(options.location_automation_enabled ?? true),
      "STW_LOCATION_AUTOMATION_ENABLED"
    ),
    debugProtocolLogging: parseBoolean(
      env.STW_DEBUG_PROTOCOL_LOGGING ?? String(options.debug_protocol_logging ?? false),
      "STW_DEBUG_PROTOCOL_LOGGING"
    ),
    logLevel: parseLogLevel(env.STW_LOG_LEVEL ?? String(options.log_level ?? "info"))
  };
}

function readAddonOptions(path: string): Record<string, unknown> {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return {};
    throw error;
  }

  try {
    const value = JSON.parse(source);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    throw new Error("invalid bridge config: options.json must contain valid JSON");
  }
}

function isNodeErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function parseLogLevel(value: string): BridgeLogLevel {
  const level = BRIDGE_LOG_LEVELS.find((candidate) => candidate === value);
  if (level) return level;
  throw new Error(
    `invalid bridge config: STW_LOG_LEVEL must be one of ${BRIDGE_LOG_LEVELS.join(", ")}`
  );
}

function parseBoolean(value: string, name: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`invalid bridge config: ${name} must be true or false`);
}

function parseBoundedSeconds(
  value: string,
  name: string,
  minimum: number,
  maximum: number
): number {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < minimum || seconds > maximum) {
    throw new Error(`invalid bridge config: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return seconds;
}

function parseRetryDelay(value: string): number {
  const delay = Number(value);
  if (!Number.isInteger(delay) || delay < 100 || delay > 10_000) {
    throw new Error("invalid bridge config: STW_BROWSER_RETRY_DELAY_MS must be an integer from 100 to 10000");
  }
  return delay;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("invalid bridge config: STW_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseHeartbeatInterval(value: string): number {
  const interval = Number(value);
  if (!Number.isInteger(interval) || interval < 1_000 || interval >= 31_000) {
    throw new Error("invalid bridge config: STW_HEARTBEAT_INTERVAL_MS must be an integer from 1000 to 30999");
  }
  return interval;
}

function parseRestartCount(value: string): number {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > 20) {
    throw new Error("invalid bridge config: STW_BROWSER_MAX_RESTARTS must be an integer from 0 to 20");
  }
  return count;
}
