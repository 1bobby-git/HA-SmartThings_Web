import { describe, expect, test, vi } from "vitest";

import {
  AdvancedCommandAdapter,
  AdvancedCommandError
} from "../../src/advanced/command-adapter.js";
import {
  CapabilityDefinitionCache,
  parseCapabilityDefinition
} from "../../src/advanced/capability-cache.js";
import {
  AdvancedSessionError,
  type AdvancedParser,
  type AdvancedRequest,
  type AuthenticatedAdvancedSession
} from "../../src/advanced/authenticated-session.js";
import type { RoutedCommandRequest } from "../../src/command/command-router.js";

class FakeSession implements AuthenticatedAdvancedSession {
  readonly requests: AdvancedRequest[] = [];
  readonly requestMock = vi.fn();
  readonly nextErrors: unknown[] = [];
  persistentError: unknown;

  constructor(public response: unknown) {}

  async request<T>(request: AdvancedRequest, parser: AdvancedParser<T>): Promise<T> {
    this.requestMock(request, parser);
    const error = this.nextErrors.shift() ?? this.persistentError;
    if (error !== undefined) throw error;
    this.requests.push(request);
    return parser(this.response);
  }
}

describe("AdvancedCommandAdapter", () => {
  test.each(["lockCodes", "samsungce.lockUsers"])(
    "never posts a %s command left in an older cached catalog",
    async (rawCapability) => {
      const session = new FakeSession({ results: [{ id: "command-1", status: "ACCEPTED" }] });
      const adapter = new AdvancedCommandAdapter({
        session,
        resolveRawDeviceId: () => "raw-device",
        resolveRawIdentifier: (value) => ({ identifier_main: "main", identifier_9b3c4d: rawCapability })[value]
      });
      await expect(adapter.execute({
        deviceId: "dev_001", component: "identifier_main", capability: "identifier_9b3c4d",
        command: "deleteCode", arguments: [1]
      })).rejects.toMatchObject({ advancedCode: "unsupported" });
      expect(session.requestMock).not.toHaveBeenCalled();
    }
  );

  test("posts a dynamic command body with resolved raw identifiers", async () => {
    const session = new FakeSession({ results: [{ id: "command-1", status: "ACCEPTED" }] });
    const adapter = new AdvancedCommandAdapter({
      session,
      resolveRawDeviceId: (value) => (value === "dev_001" ? "raw-device" : undefined),
      resolveRawIdentifier: (value) =>
        ({ identifier_main: "main", identifier_switch: "switch" })[value]
    });

    const result = await adapter.execute({
      deviceId: "dev_001",
      component: "identifier_main",
      capability: "identifier_switch",
      command: "on",
      arguments: []
    });

    expect(session.requests).toEqual([
      {
        endpoint: "commands",
        method: "POST",
        path: "/advanced/cupcake-api/api/devices/raw-device/commands",
        preferAppClient: true,
        body: {
          commands: [
            { component: "main", capability: "switch", command: "on", arguments: [] }
          ]
        }
      }
    ]);
    expect(result).toMatchObject({
      state: "ACCEPTED",
      transport: "advanced",
      commandId: "command-1"
    });
  });

  test("validates arguments from the capability definition before sending", async () => {
    const session = new FakeSession({ results: [{ status: "ACCEPTED" }] });
    const cache = new CapabilityDefinitionCache(async () =>
      parseCapabilityDefinition({
        id: "switchLevel",
        version: 1,
        attributes: {},
        commands: {
          setLevel: {
            arguments: [
              { name: "level", schema: { type: "integer", minimum: 0, maximum: 100 } }
            ]
          }
        }
      })
    );
    const adapter = new AdvancedCommandAdapter({
      session,
      capabilityCache: cache,
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: (value) =>
        value === "identifier_switchLevel" ? "switchLevel" : "main"
    });

    await expect(
      adapter.execute({
        deviceId: "dev_001",
        component: "identifier_main",
        capability: "identifier_switchLevel",
        capabilityVersion: 1,
        command: "setLevel",
        arguments: [101]
      })
    ).rejects.toThrowError(new AdvancedCommandError("invalid_arguments"));
    expect(session.requestMock).not.toHaveBeenCalled();
  });

  test("does not send a request when raw identifiers are unavailable", async () => {
    const session = new FakeSession({ results: [{ status: "ACCEPTED" }] });
    const adapter = new AdvancedCommandAdapter({
      session,
      resolveRawDeviceId: () => undefined,
      resolveRawIdentifier: () => undefined
    });

    await expect(
      adapter.execute({
        deviceId: "dev_001",
        component: "identifier_main",
        capability: "identifier_switch",
        command: "on",
        arguments: []
      })
    ).rejects.toThrowError(new AdvancedCommandError("unsupported"));
    expect(session.requestMock).not.toHaveBeenCalled();
  });


  test("does not retry an uncertain POST under production default options", async () => {
    const session = new FakeSession({results:[{status:"ACCEPTED"}]});
    session.nextErrors.push(new AdvancedSessionError("advanced_timeout", "commands"));
    const adapter = new AdvancedCommandAdapter({session, resolveRawDeviceId:()=>"fixture", resolveRawIdentifier:()=>"main"});
    await expect(adapter.execute({deviceId:"dev_001",component:"main",capability:"switch",command:"on",arguments:[]})).rejects.toThrow();
    expect(session.requestMock).toHaveBeenCalledOnce();
  });

  test("retries a transient request failure once without converting it to unsupported", async () => {
    const session = new FakeSession({ results: [{ status: "ACCEPTED" }] });
    session.nextErrors.push(
      new AdvancedSessionError("advanced_request_unavailable", "commands")
    );
    const adapter = new AdvancedCommandAdapter({
      session,
      maxAttempts: 2,
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: (value) => (value.includes("main") ? "main" : "switch")
    });

    await expect(
      adapter.execute({
        deviceId: "dev_001",
        component: "identifier_main",
        capability: "identifier_switch",
        command: "on",
        arguments: []
      })
    ).resolves.toMatchObject({ state: "ACCEPTED" });
    expect(session.requestMock).toHaveBeenCalledTimes(2);
  });

  test("classifies permission and malformed receipt failures without fallback semantics", async () => {
    const denied = new FakeSession({});
    denied.persistentError = new AdvancedSessionError(
      "advanced_permission_denied",
      "commands",
      403
    );
    const options = {
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: (value: string) => (value.includes("main") ? "main" : "switch")
    };
    const request: RoutedCommandRequest = {
      deviceId: "dev_001",
      component: "identifier_main",
      capability: "identifier_switch",
      command: "on",
      arguments: []
    };

    await expect(new AdvancedCommandAdapter({ session: denied, ...options }).execute(request))
      .rejects.toThrowError(new AdvancedCommandError("permission_denied"));

    const malformed = new FakeSession({ results: [{ status: "MAYBE" }] });
    await expect(new AdvancedCommandAdapter({ session: malformed, ...options }).execute(request))
      .rejects.toThrowError(new AdvancedCommandError("response_invalid"));
  });

  test("accepts a COMPLETED receipt from a device that already ran the command", async () => {
    // SmartThings CommandResults.status is ACCEPTED | COMPLETED | FAILED. A
    // stateless command such as speechSynthesis.speak can come back COMPLETED;
    // that is a successful receipt, not a malformed response.
    const session = new FakeSession({ results: [{ id: "command-tts", status: "COMPLETED" }] });
    const adapter = new AdvancedCommandAdapter({
      session,
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: (value) => (value.includes("main") ? "main" : "speechSynthesis")
    });

    await expect(adapter.execute({
      deviceId: "dev_001",
      component: "identifier_main",
      capability: "identifier_speechSynthesis",
      command: "speak",
      arguments: ["hello"]
    })).resolves.toMatchObject({ state: "ACCEPTED", transport: "advanced", commandId: "command-tts" });
    expect(session.requestMock).toHaveBeenCalledOnce();
  });

  test("reports a FAILED receipt as command_failed instead of a malformed response", async () => {
    const session = new FakeSession({ results: [{ status: "FAILED" }] });
    const adapter = new AdvancedCommandAdapter({
      session,
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: () => "main"
    });

    await expect(adapter.execute({
      deviceId: "dev_001", component: "main", capability: "switch", command: "on", arguments: []
    })).rejects.toThrowError(new AdvancedCommandError("command_failed"));
  });

  test("passes a caller timeout to the single-command POST and omits it otherwise", async () => {
    const session = new FakeSession({ results: [{ status: "ACCEPTED" }] });
    const adapter = new AdvancedCommandAdapter({
      session,
      resolveRawDeviceId: () => "raw-device",
      resolveRawIdentifier: (value) => (value.includes("main") ? "main" : "speechSynthesis")
    });
    const request: RoutedCommandRequest = {
      deviceId: "dev_001",
      component: "identifier_main",
      capability: "identifier_speechSynthesis",
      command: "speak",
      arguments: ["hello"]
    };

    await adapter.execute({ ...request, timeoutMs: 30_000 });
    await adapter.execute(request);

    expect(session.requests[0]).toMatchObject({ endpoint: "commands", method: "POST", timeoutMs: 30_000 });
    expect(session.requests[1]).not.toHaveProperty("timeoutMs");
  });
});

describe("opt-in multi-command validation and cancellation", () => {
  const commands: RoutedCommandRequest[] = ["on", "setLevel"].map((command, index) => ({
    deviceId: "dev_001", component: "main", capability: index ? "switchLevel" : "switch",
    capabilityVersion: 1, command, arguments: index ? [42] : []
  }));
  const definition = (id: string) => parseCapabilityDefinition({ id, version: 1, attributes: {}, commands: {
    on: { arguments: [] }, setLevel: { arguments: [{ name: "level", schema: { type: "integer", minimum: 0, maximum: 100 } }] }
  } });
  test("a superseded plan while definitions load sends no POST", async () => {
    const controller = new AbortController(); const session = new FakeSession({ results: [] });
    const cache = new CapabilityDefinitionCache(async id => { controller.abort(); return definition(id); });
    const adapter = new AdvancedCommandAdapter({ session, capabilityCache: cache,
      resolveRawDeviceId: () => "fixture-device", resolveRawIdentifier: id => id });
    await expect(adapter.executeBatch(commands, controller.signal)).rejects.toThrow();
    expect(session.requestMock).not.toHaveBeenCalled();
  });
  test("an invalid later argument prevents all commands, including the earlier on", async () => {
    const session = new FakeSession({ results: [] });
    const adapter = new AdvancedCommandAdapter({ session, capabilityCache: new CapabilityDefinitionCache(async id => definition(id)),
      resolveRawDeviceId: () => "fixture-device", resolveRawIdentifier: id => id });
    const invalid = structuredClone(commands); invalid[1]!.arguments = [101];
    await expect(adapter.executeBatch(invalid)).rejects.toThrow("invalid_arguments");
    expect(session.requestMock).not.toHaveBeenCalled();
  });
});
