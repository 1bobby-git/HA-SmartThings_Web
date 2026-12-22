import { createHash } from "node:crypto";

import type {
  DetailDiscoveryExhaustion,
  DetailDiscoveryExhaustionStore
} from "../state/detail-discovery-store.js";
import type { BridgeDevice, BridgeInventory } from "../state/device-store.js";

/** How long an exhausted, still-incomplete device is left alone across restarts. */
export const DETAIL_DISCOVERY_EXHAUSTED_RETRY_MS = 7 * 24 * 60 * 60 * 1_000;

interface DeviceDetailInspector {
  inspectDeviceDetails(input: {
    deviceName: string;
    locationId: string;
    locationNames?: Readonly<Record<string, string>>;
    roomName?: string;
    detailSettleMs?: number;
    cameraImageUrl?: string;
  }): Promise<void>;
}

/** Rest this many times as long as the visit took, so visits use at most a fifth of the time. */
const VISIT_REST_FACTOR = 4;
/** One visit that hangs must not hold up the rest of the sweep for longer than this. */
const MAX_VISIT_REST_MS = 5 * 60 * 1_000;

/**
 * Every visit loads the whole SmartThings web app in a new tab. A fast computer
 * is done within seconds, but on a Raspberry Pi 4 the visits followed each other
 * almost without a pause. The rest grows with the time a visit really took.
 */
export function detailDiscoveryRestMs(visitMs: number): number {
  return Math.min(MAX_VISIT_REST_MS, Math.max(0, visitMs) * VISIT_REST_FACTOR);
}

/** Look again this often even when no inventory-wide change was announced. */
const IDLE_RECHECK_MS = 5 * 60 * 1_000;

interface DeviceDetailDiscoveryOptions {
  inventory: () => BridgeInventory;
  /** Cheap change marker of the inventory; lets an idle pass skip the full clone. */
  revision?: () => number;
  inspector: DeviceDetailInspector;
  canInspect: () => boolean;
  resolveCameraImageUrl?: (deviceId: string) => string | undefined;
  maxAttempts?: number;
  exhaustionStore?: DetailDiscoveryExhaustionStore;
  /** How long to leave the browser alone after a visit; no rest when omitted. */
  restAfterVisitMs?: (visitMs: number) => number;
  now?: () => number;
}

export type DeviceDetailDiscoveryResult =
  | "blocked"
  | "busy"
  | "failed"
  | "idle"
  | "inspected"
  | "resting";

export interface DeviceDetailDiscoveryVisit {
  durationMs: number;
  restMs: number;
}

export interface DeviceDetailDiscoveryFailure {
  deviceId: string;
  reason: string;
}

export class DeviceDetailDiscovery {
  readonly #attempts = new Map<string, number>();
  readonly #maxAttempts: number;
  #running = false;
  #lastFailure: DeviceDetailDiscoveryFailure | undefined;
  #idleAt: { revision: number; atMs: number } | undefined;
  #rest: { fromMs: number; durationMs: number } | undefined;
  #lastVisit: DeviceDetailDiscoveryVisit | undefined;
  readonly #exhausted: Map<string, DetailDiscoveryExhaustion>;
  readonly #now: () => number;

  constructor(private readonly options: DeviceDetailDiscoveryOptions) {
    this.#maxAttempts = options.maxAttempts ?? 2;
    this.#now = options.now ?? Date.now;
    let loaded = new Map<string, DetailDiscoveryExhaustion>();
    try {
      loaded = options.exhaustionStore?.load() ?? loaded;
    } catch {
      // A missing or unreadable ledger only means devices get visited again.
    }
    this.#exhausted = loaded;
  }

  /** A new browser session starts over, but a rest that is under way still counts. */
  reset(): void {
    this.#attempts.clear();
    this.#idleAt = undefined;
    this.#lastFailure = undefined;
  }

  lastFailure(): DeviceDetailDiscoveryFailure | undefined {
    return this.#lastFailure;
  }

  lastVisit(): DeviceDetailDiscoveryVisit | undefined {
    return this.#lastVisit;
  }

  isRunning(): boolean {
    return this.#running;
  }

  async runOne(): Promise<DeviceDetailDiscoveryResult> {
    if (this.#running) return "busy";
    if (!this.options.canInspect()) return "blocked";
    if (this.#resting()) return "resting";
    const revision = this.options.revision?.();
    if (this.#stillIdle(revision)) return "idle";
    const inventory = this.options.inventory();
    const device = inventory.devices
      .filter((candidate) => this.#needsInspection(candidate))
      .sort((a, b) => inspectionPriority(a) - inspectionPriority(b))[0];
    this.#idleAt = device || revision === undefined
      ? undefined
      : { revision, atMs: this.#now() };
    if (!device) return "idle";
    this.#attempts.set(device.id, (this.#attempts.get(device.id) ?? 0) + 1);
    this.#running = true;
    const startedAtMs = this.#now();
    try {
      const locationNames = Object.fromEntries(
        inventory.locations.map((location) => [location.id, location.name])
      );
      const roomName = device.roomId
        ? inventory.rooms.find((room) => room.id === device.roomId)?.name
        : undefined;
      const cameraImageUrl = isCameraImageDevice(device)
        ? this.options.resolveCameraImageUrl
          ? this.options.resolveCameraImageUrl(device.id)
          : observedCameraImageUrl(device)
        : undefined;
      await this.options.inspector.inspectDeviceDetails({
        deviceName: device.name,
        locationId: device.locationId,
        locationNames,
        ...(roomName ? { roomName } : {}),
        ...(isCameraImageDevice(device) ? { detailSettleMs: 5_000 } : {}),
        ...(cameraImageUrl ? { cameraImageUrl } : {})
      });
      this.#lastFailure = undefined;
      this.#recordExhaustion(device);
      return "inspected";
    } catch (error) {
      if (error instanceof Error && error.message === "detail_discovery_preempted") {
        const attempts = (this.#attempts.get(device.id) ?? 1) - 1;
        if (attempts > 0) this.#attempts.set(device.id, attempts);
        else this.#attempts.delete(device.id);
        return "blocked";
      }
      this.#lastFailure = {
        deviceId: device.id,
        reason: safeFailureReason(error)
      };
      this.#recordExhaustion(device);
      return "failed";
    } finally {
      // A failed or interrupted visit loaded the page too, so it earns a rest as well.
      this.#restAfterVisit(startedAtMs);
      this.#running = false;
    }
  }

  #restAfterVisit(startedAtMs: number): void {
    const fromMs = this.#now();
    const durationMs = Math.max(0, fromMs - startedAtMs);
    const restMs = this.options.restAfterVisitMs?.(durationMs) ?? 0;
    this.#rest = restMs > 0 ? { fromMs, durationMs: restMs } : undefined;
    this.#lastVisit = { durationMs, restMs };
  }

  #resting(): boolean {
    if (this.#rest === undefined) return false;
    const elapsedMs = this.#now() - this.#rest.fromMs;
    // A clock that was set back must not turn a short rest into a long one.
    if (elapsedMs >= 0 && elapsedMs < this.#rest.durationMs) return true;
    this.#rest = undefined;
    return false;
  }

  #stillIdle(revision: number | undefined): boolean {
    if (this.#idleAt === undefined || this.#idleAt.revision !== revision) return false;
    const elapsedMs = this.#now() - this.#idleAt.atMs;
    return elapsedMs >= 0 && elapsedMs < IDLE_RECHECK_MS;
  }

  #needsInspection(device: BridgeDevice): boolean {
    const attempts = this.#attempts.get(device.id) ?? 0;
    if (attempts >= this.#maxAttempts) return false;
    // Controls persist across Bridge restarts, so a device whose detail
    // controls are already complete needs no page visit. Re-inspecting every
    // device on each restart kept Chromium busy for hours.
    if (isCameraImageDevice(device)) return true;
    if (discoveryComplete(device)) return false;
    return !this.#recentlyExhausted(device);
  }

  #recentlyExhausted(device: BridgeDevice): boolean {
    const record = this.#exhausted.get(device.id);
    return (
      record !== undefined &&
      record.nameHash === nameHash(device.name) &&
      this.#now() - record.exhaustedAtMs < DETAIL_DISCOVERY_EXHAUSTED_RETRY_MS
    );
  }

  #recordExhaustion(device: BridgeDevice): void {
    // Cameras are visited every session for their image, so they never count.
    if (!this.options.exhaustionStore || isCameraImageDevice(device)) return;
    if ((this.#attempts.get(device.id) ?? 0) < this.#maxAttempts) return;
    this.#exhausted.set(device.id, {
      nameHash: nameHash(device.name),
      exhaustedAtMs: this.#now()
    });
    try {
      this.options.exhaustionStore.save(this.#exhausted);
    } catch {
      // Persisting is best effort; the in-memory ledger still applies.
    }
  }
}

function nameHash(name: string): string {
  return createHash("sha256").update(name).digest("hex");
}

function safeFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.length <= 80 &&
    /^[a-z0-9_-]+$/u.test(message) &&
    !/(?:authorization|cookie|password|token|secret|csrf|session)/iu.test(message)
  ) {
    return message;
  }
  return "detail_discovery_error";
}

function hasActionableControl(device: BridgeDevice): boolean {
  return (device.controls ?? []).some(
    (control) => control.kind !== "value" && !isRefreshControl(control)
  );
}

function discoveryComplete(device: BridgeDevice): boolean {
  return hasActionableControl(device) && hasExactPrimaryToggle(device);
}

function hasExactPrimaryToggle(device: BridgeDevice): boolean {
  const controls = device.controls ?? [];
  return device.states
    .filter((state) => state.attribute === "switch")
    .every((state) => {
      const matches = controls.filter(
        (control) =>
          control.kind === "toggle" &&
          control.component === state.component &&
          control.capability === state.capability &&
          control.attribute === state.attribute
      );
      const actionMatches = matches.filter((control) => control.id.startsWith("action:"));
      return matches.length === 1 || (matches.length > 1 && actionMatches.length === 1);
    });
}

function isRefreshControl(control: NonNullable<BridgeDevice["controls"]>[number]): boolean {
  return control.command === "refresh" || control.attribute === "refresh";
}

const refreshDetailAttributes = new Set(["battery", "contact", "signalMetrics"]);

function inspectionPriority(device: BridgeDevice): number {
  if (isCameraImageDevice(device)) {
    return -2;
  }
  // A power switch without its exact toggle can gain a working control from the
  // visit, so it goes before sensors that only gain a refresh button.
  if (!hasExactPrimaryToggle(device)) {
    return -1;
  }
  if (!hasActionableControl(device)) {
    const valuePriority = refreshDetailValuePriority(device);
    if (valuePriority !== undefined) {
      return valuePriority;
    }
    return 3;
  }
  return 5;
}

function refreshDetailValuePriority(device: BridgeDevice): number | undefined {
  const attributes = new Set(device.states.map((state) => state.attribute));
  if (
    attributes.has("contact") &&
    attributes.has("battery") &&
    attributes.has("signalMetrics")
  ) {
    return 0;
  }
  if (attributes.has("signalMetrics")) {
    return 1;
  }
  if ([...attributes].some((attribute) => refreshDetailAttributes.has(attribute))) {
    return 2;
  }
  return undefined;
}

const cameraImageAttributes = new Set([
  "captureTime",
  "clip",
  "image",
  "imageTransferProgress",
  "stream"
]);

function isCameraImageDevice(device: BridgeDevice): boolean {
  const attributes = new Set(device.states.map((state) => state.attribute));
  if (![...attributes].some((attribute) => cameraImageAttributes.has(attribute))) {
    return false;
  }
  const identity = `${device.name} ${device.type ?? ""} ${device.presentation?.assetType ?? ""}`.toLowerCase();
  if (/\b(?:camera|cam|cctv|homecam)\b/u.test(identity) || /(?:보안 카메라|카메라|홈캠)/u.test(identity)) {
    return true;
  }
  return (
    (["clip", "stream"] as const).some((attribute) => attributes.has(attribute)) &&
    (["captureTime", "image"] as const).some((attribute) => attributes.has(attribute))
  );
}

function observedCameraImageUrl(device: BridgeDevice): string | undefined {
  const imageState = device.states.find(
    (state) => state.attribute === "image" && typeof state.value === "string"
  );
  return typeof imageState?.value === "string" ? imageState.value : undefined;
}
