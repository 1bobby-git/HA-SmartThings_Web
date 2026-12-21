import type {
  ComponentTransactionExecutionInput,
  DeviceActionCommand,
  DeviceActionExecutionInput,
  SafeCommandExecutor
} from "./command-service.js";
import {
  ComponentCommandExecutor,
  type ComponentCommandDiagnostic
} from "./component-command-executor.js";
import {
  CommandTransportError,
  OrderedCommandRouter,
  type CommandTransport,
  type CommandTransportReceipt,
  type RoutedCommandRequest
} from "./command-router.js";

type LegacyDeviceActionExecutionInput = Omit<
  DeviceActionExecutionInput,
  "command" | "requireAdvanced"
> & {
  command: DeviceActionCommand;
};

const legacyDeviceActionCommands = new Set<string>([
  "on",
  "off",
  "refresh",
  "press",
  "setNumber",
  "setVolume",
  "play",
  "pause",
  "stop",
  "nextTrack",
  "previousTrack",
  "fastForward",
  "rewind",
  "mute",
  "unmute",
  "playTrackAndResume",
  "setInputSource",
  "setRepeat",
  "setShuffle",
  "setFanMode",
  "setOption",
  "open",
  "close",
  "openShade",
  "closeShade",
  "setPosition"
]);

export interface LegacyWebCommandExecutor {
  executeDeviceAction(
    input: LegacyDeviceActionExecutionInput
  ): Promise<"location_native" | "dom" | void>;
  executeLocationNative?(input: LegacyDeviceActionExecutionInput): Promise<void>;
  executeDomFallback?(input: LegacyDeviceActionExecutionInput): Promise<void>;
  executeScene?: SafeCommandExecutor["executeScene"];
  executeLocationAction?: SafeCommandExecutor["executeLocationAction"];
}

export interface CommandRouteDiagnostic {
  transport: "advanced" | "location_native" | "dom";
  stage: "dispatch" | "receipt";
  outcome: "attempt" | "accepted" | "failed";
  code?: string;
  mode?: "batch" | "sequence";
  commandCount?: number;
}

export interface AdvancedFirstCommandExecutorOptions {
  locationExecutor?: Pick<SafeCommandExecutor, "executeLocationAction">;
  now?: () => number;
  domFallbackEnabled?: boolean;
  lightCommandBatchEnabled?: boolean;
  canUseAdvanced?: (input: DeviceActionExecutionInput) => boolean;
  onDiagnostic?: (event: CommandRouteDiagnostic) => void;
  onComponentDiagnostic?: (event: ComponentCommandDiagnostic) => void;
}

export class AdvancedFirstCommandExecutor implements SafeCommandExecutor {
  readonly #componentExecutor: ComponentCommandExecutor;
  readonly #now: () => number;
  readonly #domFallbackEnabled: boolean;
  readonly #canUseAdvanced: (input: DeviceActionExecutionInput) => boolean;
  readonly #onDiagnostic: ((event: CommandRouteDiagnostic) => void) | undefined;

  constructor(
    private readonly advanced: CommandTransport,
    private readonly legacy: LegacyWebCommandExecutor,
    private readonly options: AdvancedFirstCommandExecutorOptions = {}
  ) {
    this.#componentExecutor = new ComponentCommandExecutor(
      advanced,
      options.onComponentDiagnostic
    );
    this.#now = options.now ?? Date.now;
    this.#domFallbackEnabled = options.domFallbackEnabled ?? true;
    this.#canUseAdvanced = options.canUseAdvanced ?? (() => false);
    this.#onDiagnostic = options.onDiagnostic;
  }

  async executeComponentTransaction(
    input: ComponentTransactionExecutionInput
  ): Promise<CommandTransportReceipt[]> {
    return await this.#componentExecutor.execute(input);
  }

  async executeDeviceAction(
    input: DeviceActionExecutionInput
  ): Promise<CommandTransportReceipt> {
    if (input.requireLocationNative === true) {
      return await this.#executeVerifiedWeb(input);
    }
    if (input.requireAdvanced === true || this.#canUseAdvanced(input)) {
      return await this.#executeAdvanced(input);
    }
    return await this.#executeVerifiedWeb(input);
  }

  async executeLightPlan(actions: RoutedCommandRequest[], signal?: AbortSignal): Promise<CommandTransportReceipt> {
    if (!this.advanced.executeSequence && !this.advanced.executeBatch) throw new Error("command_control_not_found");
    if (signal?.aborted) throw new Error("command_superseded");
    // Opt-in only until this bulb's multi-command handling has been observed.
    // Separate hue/saturation setters keep the established serial path.
    const batch = this.options.lightCommandBatchEnabled === true && this.advanced.executeBatch && actions.length > 1 &&
      actions.every(action => ["on", "setLevel", "setColor", "setColorTemperature"].includes(action.command));
    this.#diagnostic({ transport: "advanced", stage: "dispatch", outcome: "attempt",
      mode: batch ? "batch" : "sequence", commandCount: actions.length });
    try {
      const receipt = batch
        ? await this.advanced.executeBatch!(actions, signal)
        : this.advanced.executeSequence ? await this.advanced.executeSequence(actions, signal)
        : await this.advanced.executeBatch!(actions, signal);
      this.#diagnostic({ transport: "advanced", stage: "receipt", outcome: "accepted" });
      return receipt;
    } catch (error) {
      this.#diagnostic({ transport: "advanced", stage: "dispatch", outcome: "failed", code: safeCommandCode(error) });
      if (signal?.aborted) throw new Error("command_superseded");
      throw new Error(error instanceof CommandTransportError && error.code === "authentication"
        ? "command_login_required" : "command_execution_failed");
    }
  }

  async #executeAdvanced(
    input: DeviceActionExecutionInput
  ): Promise<CommandTransportReceipt> {
    const routed = {
      deviceId: input.deviceId,
      component: input.component,
      capability: input.capability,
      ...(input.capabilityVersion === undefined
        ? {}
        : { capabilityVersion: input.capabilityVersion }),
      command: input.nativeCommand ?? input.optionCommand ?? input.command,
      arguments: input.arguments,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
    };
    this.#diagnostic({ transport: "advanced", stage: "dispatch", outcome: "attempt" });
    try {
      const receipt = await new OrderedCommandRouter({ advanced: this.advanced }).execute(routed);
      this.#diagnostic({ transport: "advanced", stage: "receipt", outcome: "accepted" });
      return receipt;
    } catch (error) {
      this.#diagnostic({ transport: "advanced", stage: "dispatch", outcome: "failed", code: advancedFailureCode(error) });
      if (error instanceof CommandTransportError) {
        if (error.code === "authentication") throw new Error("command_login_required");
        if (error.code === "unsupported") throw new Error("command_control_not_found");
        throw new Error("command_execution_failed");
      }
      throw error;
    }
  }

  async #executeVerifiedWeb(
    input: DeviceActionExecutionInput
  ): Promise<CommandTransportReceipt> {
    if (!legacyDeviceActionCommands.has(input.command)) {
      throw new Error("command_control_not_found");
    }
    const legacyInput = input as LegacyDeviceActionExecutionInput;
    const executeLocationNative = this.legacy.executeLocationNative?.bind(this.legacy);
    const executeDomFallback = this.legacy.executeDomFallback?.bind(this.legacy);
    const requireLocationNative = input.requireLocationNative === true;
    if (executeLocationNative && (executeDomFallback || requireLocationNative)) {
      const sentAtMs = this.#now();
      this.#diagnostic({
        transport: "location_native",
        stage: "dispatch",
        outcome: "attempt"
      });
      try {
        await executeLocationNative(legacyInput);
        this.#diagnostic({
          transport: "location_native",
          stage: "receipt",
          outcome: "accepted"
        });
        return {
          state: "ACCEPTED",
          transport: "location_native",
          sentAtMs,
          acceptedAtMs: this.#now()
        };
      } catch (error) {
        this.#diagnostic({
          transport: "location_native",
          stage: "dispatch",
          outcome: "failed",
          code: nativeFailureCode(error)
        });
        if (!(error instanceof Error) || error.message !== "command_native_unavailable") {
          throw error;
        }
      }
      if (requireLocationNative || !this.#domFallbackEnabled || !executeDomFallback) {
        throw new Error("command_control_not_found");
      }
      this.#diagnostic({
        transport: "dom",
        stage: "dispatch",
        outcome: "attempt"
      });
      try {
        await executeDomFallback(legacyInput);
        this.#diagnostic({
          transport: "dom",
          stage: "receipt",
          outcome: "accepted"
        });
        return {
          state: "ACCEPTED",
          transport: "dom",
          sentAtMs,
          acceptedAtMs: this.#now()
        };
      } catch (error) {
        this.#diagnostic({
          transport: "dom",
          stage: "dispatch",
          outcome: "failed",
          code: safeCommandCode(error)
        });
        throw error;
      }
    }
    if (requireLocationNative) {
      throw new Error("command_control_not_found");
    }
    this.#diagnostic({
      transport: "location_native",
      stage: "dispatch",
      outcome: "attempt"
    });
    const sentAtMs = this.#now();
    try {
      const transport = (await this.legacy.executeDeviceAction(legacyInput)) ?? "location_native";
      this.#diagnostic({
        transport,
        stage: "receipt",
        outcome: "accepted"
      });
      return {
        state: "ACCEPTED",
        transport,
        sentAtMs,
        acceptedAtMs: this.#now()
      };
    } catch (error) {
      this.#diagnostic({
        transport: "location_native",
        stage: "dispatch",
        outcome: "failed",
        code: nativeFailureCode(error)
      });
      throw error;
    }
  }

  #diagnostic(event: CommandRouteDiagnostic): void {
    try {
      this.#onDiagnostic?.(event);
    } catch {
      // Diagnostics must never change command execution.
    }
  }

  async executeScene(
    input: Parameters<NonNullable<SafeCommandExecutor["executeScene"]>>[0]
  ): Promise<void> {
    if (!this.legacy.executeScene) throw new Error("command_control_not_found");
    await this.legacy.executeScene(input);
  }

  async executeLocationAction(
    input: Parameters<NonNullable<SafeCommandExecutor["executeLocationAction"]>>[0]
  ): Promise<void | "location_native"> {
    if (this.options.locationExecutor) {
      const execute = this.options.locationExecutor.executeLocationAction;
      if (!execute) throw new Error("command_execution_failed");
      return await execute.call(this.options.locationExecutor, input);
    }
    if (!this.legacy.executeLocationAction) throw new Error("command_control_not_found");
    return await this.legacy.executeLocationAction(input);
  }
}

/** Keep the fixed transport reason (timeout, response_invalid, command_failed,
 * http_error...) in the log; the caller still only sees the safe command code. */
function advancedFailureCode(error: unknown): string {
  if (error instanceof CommandTransportError && /^[a-z_]{1,40}$/u.test(error.message)) {
    return `advanced_${error.message}`;
  }
  return safeCommandCode(error);
}

/** Same for the page's own device service: log why it refused the command. Only a
 * closed token attached by the command page is used, never an error message. */
function nativeFailureCode(error: unknown): string {
  const code = safeCommandCode(error);
  if (code !== "command_execution_failed" || !(error instanceof Error)) return code;
  const reason = (error as Error & { nativeReason?: unknown }).nativeReason;
  return typeof reason === "string" && /^[a-z0-9_]{1,32}$/u.test(reason) ? `native_${reason}` : code;
}

function safeCommandCode(error: unknown): string {
  if (
    error instanceof Error &&
    /^command_[a-z0-9_]+$/u.test(error.message)
  ) {
    return error.message;
  }
  return "command_execution_failed";
}
