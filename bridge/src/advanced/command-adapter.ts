import type { AuthenticatedAdvancedSession } from "./authenticated-session.js";
import { AdvancedSessionError } from "./authenticated-session.js";
import {
  CapabilityValidationError,
  validateCommandArguments,
  type CapabilityDefinitionCache
} from "./capability-cache.js";
import { advancedEndpoints } from "./endpoints.js";
import { isDoorCodeCapability } from "./safe-command-policy.js";
import type { AdvancedCommandBody } from "./types.js";
import {
  CommandTransportError,
  type CommandTransport,
  type CommandTransportErrorCode,
  type CommandTransportReceipt,
  type RoutedCommandRequest
} from "../command/command-router.js";

export type AdvancedCommandErrorCode =
  | "unsupported"
  | "invalid_arguments"
  | "authentication_failed"
  | "permission_denied"
  | "device_offline"
  | "request_failed"
  | "timeout"
  | "http_error"
  | "response_invalid"
  | "command_failed";

export class AdvancedCommandError extends CommandTransportError {
  constructor(readonly advancedCode: AdvancedCommandErrorCode) {
    super(transportCode(advancedCode), "advanced");
    this.message = advancedCode;
    this.name = "AdvancedCommandError";
  }
}

export interface AdvancedCommandAdapterOptions {
  session: AuthenticatedAdvancedSession;
  resolveRawDeviceId: (alias: string) => string | undefined;
  resolveRawIdentifier: (alias: string) => string | undefined;
  capabilityCache?: CapabilityDefinitionCache;
  maxAttempts?: number;
  now?: () => number;
}

const TOKEN = /^[A-Za-z0-9_.:-]{1,256}$/u;
/** The authenticated page request rejects anything above this bound. */
const MAX_COMMAND_TIMEOUT_MS = 60_000;

export class AdvancedCommandAdapter implements CommandTransport {
  readonly name = "advanced" as const;
  readonly #maxAttempts: number;
  readonly #now: () => number;

  constructor(private readonly options: AdvancedCommandAdapterOptions) {
    this.#maxAttempts = options.maxAttempts ?? 1;
    if (!Number.isSafeInteger(this.#maxAttempts) || this.#maxAttempts < 1 || this.#maxAttempts > 3) {
      throw new Error("advanced_command_attempts_invalid");
    }
    this.#now = options.now ?? Date.now;
  }

  async execute(request: RoutedCommandRequest): Promise<CommandTransportReceipt> {
    const deviceId = this.options.resolveRawDeviceId(request.deviceId);
    const component = resolveIdentifier(request.component, this.options.resolveRawIdentifier);
    const capability = resolveIdentifier(request.capability, this.options.resolveRawIdentifier);
    if (!deviceId || !component || !capability) throw new AdvancedCommandError("unsupported");
    // A catalog cached by an older Bridge may still list door-code commands.
    if (isDoorCodeCapability(capability)) throw new AdvancedCommandError("unsupported");
    if (!TOKEN.test(request.command)) throw new AdvancedCommandError("invalid_arguments");
    if (
      request.timeoutMs !== undefined &&
      (!Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs < 1 ||
        request.timeoutMs > MAX_COMMAND_TIMEOUT_MS)
    ) {
      throw new AdvancedCommandError("invalid_arguments");
    }
    let arguments_: unknown[];
    try {
      arguments_ = await this.validateArguments(capability, request);
      assertJsonArguments(arguments_);
    } catch (error) {
      if (error instanceof AdvancedCommandError) throw error;
      if (error instanceof CapabilityValidationError) {
        if (error.code === "unsupported_command") throw new AdvancedCommandError("unsupported");
        throw new AdvancedCommandError("invalid_arguments");
      }
      throw error;
    }

    const body: AdvancedCommandBody = {
      commands: [
        {
          component,
          capability,
          command: request.command,
          arguments: arguments_
        }
      ]
    };
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
      try {
        const sentAtMs = this.#now();
        return await this.options.session.request(
          {
            endpoint: "commands",
            method: "POST",
            path: advancedEndpoints.deviceCommands(deviceId),
            body,
            ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
            // Use the live application service for single switch commands too.
            // Only fall back when no application command has been attempted.
            ...(capability === "switch" && ["on", "off"].includes(request.command)
              ? { preferAppClient: true } : {})
          },
          (value) => parseReceipt(value, sentAtMs, this.#now())
        );
      } catch (error) {
        const classified = classifyError(error);
        if (
          attempt < this.#maxAttempts &&
          (classified.advancedCode === "request_failed" || classified.advancedCode === "timeout")
        ) {
          continue;
        }
        throw classified;
      }
    }
    throw new AdvancedCommandError("request_failed");
  }

  async executeBatch(requests: RoutedCommandRequest[], signal?: AbortSignal): Promise<CommandTransportReceipt> {
    if (requests.length < 2 || requests.length > 4 || requests.some((entry) =>
        entry.deviceId !== requests[0]!.deviceId || entry.component !== requests[0]!.component ||
        !["on", "setLevel", "setHue", "setSaturation", "setColor", "setColorTemperature"].includes(entry.command) ||
        entry.capabilityVersion === undefined) || !this.options.capabilityCache) {
      throw new AdvancedCommandError("invalid_arguments");
    }
    if (signal?.aborted) throw new Error("command_superseded");
    const deviceId = this.options.resolveRawDeviceId(requests[0]!.deviceId);
    if (!deviceId) throw new AdvancedCommandError("unsupported");
    const commands: AdvancedCommandBody["commands"] = [];
    try {
      for (const request of requests) {
        const component = resolveIdentifier(request.component, this.options.resolveRawIdentifier);
        const capability = resolveIdentifier(request.capability, this.options.resolveRawIdentifier);
        if (!component || !capability) throw new AdvancedCommandError("unsupported");
        const arguments_ = await this.validateArguments(capability, request);
        assertJsonArguments(arguments_);
        commands.push({ component, capability, command: request.command, arguments: arguments_ });
      }
      if (signal?.aborted) throw new Error("command_superseded");
      const sentAtMs = this.#now();
      return await this.options.session.request({ endpoint: "commands", method: "POST",
        path: advancedEndpoints.deviceCommands(deviceId), body: { commands }, preferAppClient: true }, (value) => {
        if (!isRecord(value) || !Array.isArray(value.results) || value.results.length !== commands.length) {
          throw new AdvancedCommandError("response_invalid");
        }
        // One rejection (including partial execution) fails the plan. Never retry
        // an ambiguous POST or invent an automatic rollback of a physical light.
        for (const result of value.results) parseReceipt({ results: [result] }, sentAtMs, this.#now());
        return { state: "ACCEPTED", transport: "advanced", sentAtMs, acceptedAtMs: this.#now() };
      });
    } catch (error) { throw classifyError(error); }
  }

  /** Match Advanced's individual controls: validate ALL inputs, then POST each
   * command in order. Acceptance is not physical confirmation. Never replay a
   * timeout or send the rest of a superseded plan after its in-flight POST ends.
   */
  async executeSequence(requests: RoutedCommandRequest[], signal?: AbortSignal): Promise<CommandTransportReceipt> {
    if (requests.length < 1 || requests.length > 4 || !this.options.capabilityCache || requests.some((item) =>
        item.deviceId !== requests[0]!.deviceId || item.component !== requests[0]!.component ||
        item.capabilityVersion === undefined ||
        !["on", "off", "setLevel", "setColor", "setHue", "setSaturation", "setColorTemperature"].includes(item.command))) {
      throw new AdvancedCommandError("invalid_arguments");
    }
    const deviceId = this.options.resolveRawDeviceId(requests[0]!.deviceId);
    if (!deviceId) throw new AdvancedCommandError("unsupported");
    const commands: AdvancedCommandBody["commands"] = [];
    const checkCurrent = () => { if (signal?.aborted) throw new Error("command_superseded"); };
    try {
      for (const request of requests) {
        checkCurrent();
        const component = resolveIdentifier(request.component, this.options.resolveRawIdentifier);
        const capability = resolveIdentifier(request.capability, this.options.resolveRawIdentifier);
        if (!component || !capability) throw new AdvancedCommandError("unsupported");
        const arguments_ = await this.validateArguments(capability, request);
        assertJsonArguments(arguments_);
        commands.push({ component, capability, command: request.command, arguments: arguments_ });
      }
      const sentAtMs = this.#now();
      let acceptedAtMs = sentAtMs;
      for (const command of commands) {
        checkCurrent();
        const stepSentAtMs = this.#now();
        const receipt = await this.options.session.request({ endpoint: "commands", method: "POST",
          path: advancedEndpoints.deviceCommands(deviceId), body: { commands: [command] }, preferAppClient: true },
          (value) => parseReceipt(value, stepSentAtMs, this.#now()));
        acceptedAtMs = receipt.acceptedAtMs;
      }
      checkCurrent();
      return { state: "ACCEPTED", transport: "advanced", sentAtMs, acceptedAtMs };
    } catch (error) {
      checkCurrent();
      throw classifyError(error);
    }
  }

  private async validateArguments(
    rawCapabilityId: string,
    request: RoutedCommandRequest
  ): Promise<unknown[]> {
    if (!this.options.capabilityCache || request.capabilityVersion === undefined) {
      return [...request.arguments];
    }
    const definition = await this.options.capabilityCache.get(
      rawCapabilityId,
      request.capabilityVersion
    );
    return validateCommandArguments(definition, request.command, request.arguments);
  }
}

function parseReceipt(
  value: unknown,
  sentAtMs: number,
  acceptedAtMs: number
): CommandTransportReceipt {
  if (!isRecord(value) || !Array.isArray(value.results) || value.results.length !== 1) {
    throw new AdvancedCommandError("response_invalid");
  }
  const first = value.results[0];
  if (!isRecord(first) || typeof first.status !== "string") {
    throw new AdvancedCommandError("response_invalid");
  }
  if (first.status === "UNSUPPORTED" || first.status === "NOT_SUPPORTED") {
    throw new AdvancedCommandError("unsupported");
  }
  // SmartThings CommandResults.status is ACCEPTED | COMPLETED | FAILED. A device
  // that already ran the command (for example a stateless speechSynthesis.speak)
  // answers COMPLETED; both are delivery receipts, never state confirmation.
  if (first.status === "FAILED") throw new AdvancedCommandError("command_failed");
  if (first.status !== "ACCEPTED" && first.status !== "COMPLETED") {
    throw new AdvancedCommandError("response_invalid");
  }
  const commandId = typeof first.id === "string" && first.id.length <= 256 ? first.id : undefined;
  return {
    state: "ACCEPTED",
    transport: "advanced",
    sentAtMs,
    acceptedAtMs,
    ...(commandId === undefined ? {} : { commandId })
  };
}

function classifyError(error: unknown): AdvancedCommandError {
  if (error instanceof AdvancedCommandError) return error;
  if (error instanceof CapabilityValidationError) {
    return new AdvancedCommandError(
      error.code === "unsupported_command" ? "unsupported" : "invalid_arguments"
    );
  }
  if (error instanceof AdvancedSessionError) {
    if (error.code === "advanced_authentication_failed") {
      return new AdvancedCommandError("authentication_failed");
    }
    if (error.code === "advanced_permission_denied") {
      return new AdvancedCommandError("permission_denied");
    }
    if (error.code === "advanced_timeout") return new AdvancedCommandError("timeout");
    if (error.code === "advanced_http_error") {
      if (error.status === 409 || error.status === 423) {
        return new AdvancedCommandError("device_offline");
      }
      return new AdvancedCommandError("http_error");
    }
    if (error.code === "advanced_response_invalid") {
      return new AdvancedCommandError("response_invalid");
    }
    return new AdvancedCommandError("request_failed");
  }
  return new AdvancedCommandError("request_failed");
}

function resolveIdentifier(
  value: string,
  resolveRaw: (alias: string) => string | undefined
): string | undefined {
  if (value.startsWith("identifier_")) return resolveRaw(value);
  return TOKEN.test(value) ? value : undefined;
}

function assertJsonArguments(values: unknown[]): void {
  try {
    const serialized = JSON.stringify(values);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > 16_384) {
      throw new AdvancedCommandError("invalid_arguments");
    }
  } catch (error) {
    if (error instanceof AdvancedCommandError) throw error;
    throw new AdvancedCommandError("invalid_arguments");
  }
}

function transportCode(code: AdvancedCommandErrorCode): CommandTransportErrorCode {
  if (code === "unsupported") return "unsupported";
  if (code === "authentication_failed") return "authentication";
  if (code === "permission_denied") return "permission";
  if (code === "invalid_arguments") return "invalid_arguments";
  if (code === "device_offline") return "offline";
  if (code === "response_invalid") return "response_invalid";
  if (code === "http_error") return "http_error";
  if (code === "command_failed") return "rejected";
  return "transient";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
