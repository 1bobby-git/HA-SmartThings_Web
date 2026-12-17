import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { installCdpNetworkObserver } from "../../src/inspector/cdp-network.js";
import { SqliteAliasStore } from "../../src/security/alias-store.js";
import { createRedactor } from "../../src/security/redactor.js";
import { CaptureStore } from "../../src/state/capture-store.js";

class FakeSession {
  handlers = new Map<string, ((payload: unknown) => void)[]>();
  bodyResult: unknown = { body: '{"locationId":"raw-location","token":"secret"}', base64Encoded: false };
  send = vi.fn(async (method: string) => {
    if (method === "Network.getResponseBody") {
      if (this.bodyResult instanceof Error) {
        throw this.bodyResult;
      }
      return this.bodyResult;
    }
    return {};
  });

  on(event: string, handler: (payload: unknown) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }

  async emit(event: string, payload: unknown): Promise<void> {
    await Promise.all((this.handlers.get(event) ?? []).map((handler) => handler(payload)));
  }
}

async function withPersistedCaptures<T>(
  fn: (store: CaptureStore, redact: ReturnType<typeof createRedactor>) => T | Promise<T>
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "stw-cdp-capture-"));
  let aliases: SqliteAliasStore | undefined;
  let store: CaptureStore | undefined;
  try {
    aliases = new SqliteAliasStore(join(root, "aliases.sqlite"), "unit-secret");
    store = new CaptureStore(join(root, "captures.sqlite"));
    return await fn(store, createRedactor(aliases));
  } finally {
    store?.close();
    aliases?.close();
    rmSync(root, { force: true, recursive: true });
  }
}

describe("installCdpNetworkObserver", () => {
  test("records sanitized CDP frames and bounded response bodies", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const redact = vi.fn((value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("raw-location", "loc_001").replaceAll("secret", "[REDACTED]"))
    );

    await installCdpNetworkObserver(session, { write }, redact, { responseBodyLimitBytes: 200 });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "1",
      response: { payloadData: '{"locationId":"raw-location"}', opcode: 1 }
    });
    await session.emit("Network.eventSourceMessageReceived", {
      requestId: "2",
      eventName: "message",
      data: '{"token":"secret"}'
    });
    await session.emit("Network.responseReceived", {
      requestId: "3",
      response: { mimeType: "application/json", url: "https://example.test/state" },
      type: "XHR"
    });
    await session.handlers.get("Network.loadingFinished")?.[0]?.({ requestId: "3" });

    expect(session.send).toHaveBeenCalledWith("Network.enable");
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ source: "cdp-websocket-frame" }));
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ source: "cdp-eventsource" }));
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ source: "cdp-response-body" }));
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/raw-location|secret/);
  });

  test("records CDP binary websocket frames as decoded metadata without raw payload", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const onRawWebSocketBinaryFrame = vi.fn();
    await installCdpNetworkObserver(session, { write }, (value) => value, {
      onRawWebSocketBinaryFrame
    });
    const bytes = Uint8Array.from([0, 1, 2, 3, 4]);
    const payloadData = Buffer.from(bytes).toString("base64");

    await session.emit("Network.webSocketFrameReceived", {
      requestId: "1",
      response: { payloadData, opcode: 2 }
    });

    const frameRecord = write.mock.calls.find(([record]) => record.source === "cdp-websocket-frame")?.[0];
    expect(frameRecord.payload).toMatchObject({
      direction: "received",
      payload: {
        opcode: 2,
        binary: true,
        byteLength: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex")
      }
    });
    expect(JSON.stringify(frameRecord.payload)).not.toContain(payloadData);
    expect(onRawWebSocketBinaryFrame).toHaveBeenCalledOnce();
    expect(onRawWebSocketBinaryFrame).toHaveBeenCalledWith(
      "received",
      expect.objectContaining({ byteLength: bytes.byteLength }),
      expect.stringMatching(/:1$/u)
    );
  });

  test("bounds CDP opcode-1 websocket payloadData by UTF-8 bytes", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const redact = vi.fn((value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("raw-location", "loc_001").replaceAll("secret", "[REDACTED]"))
    );

    const payloadData = '{"locationId":"raw-location","suffix":"secret-tail"}';

    await installCdpNetworkObserver(session, { write }, redact, { responseBodyLimitBytes: 12 });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "1",
      response: {
        payloadData,
        opcode: 1
      }
    });

    const frameRecord = write.mock.calls.find(([record]) => record.source === "cdp-websocket-frame")?.[0];
    expect(frameRecord.payload).toMatchObject({
      direction: "received",
      payload: {
        requestId: "1",
        response: {
          opcode: 1,
          payloadData: '{"locationId',
          byteLength: Buffer.byteLength(payloadData, "utf8"),
          truncated: true
        }
      }
    });
    expect(JSON.stringify(frameRecord.payload)).not.toMatch(/raw-location|secret-tail/);
  });

  test("tags CDP websocket frames with a session-scoped Chrome request id", async () => {
    const session = new FakeSession();
    const write = vi.fn();

    await installCdpNetworkObserver(session, { write }, (value) => value);
    await session.emit("Network.webSocketFrameSent", {
      requestId: "socket-1",
      response: { payloadData: '421["find","api/room",{}]', opcode: 1 }
    });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "socket-2",
      response: { payloadData: "431[null,[]]", opcode: 1 }
    });

    const frames = write.mock.calls
      .map(([record]) => record)
      .filter((record) => record.source === "cdp-websocket-frame")
      .map((record) => record.payload);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual(
      expect.objectContaining({ direction: "sent", connectionId: expect.stringMatching(/:socket-1$/u) })
    );
    expect(frames[1]).toEqual(
      expect.objectContaining({ direction: "received", connectionId: expect.stringMatching(/:socket-2$/u) })
    );
    expect(String(frames[0]?.connectionId).split(":", 1)[0]).toBe(
      String(frames[1]?.connectionId).split(":", 1)[0]
    );
  });

  test("keeps reused Chrome request ids isolated across CDP sessions", async () => {
    const first = new FakeSession();
    const second = new FakeSession();
    const firstObserver = vi.fn();
    const secondObserver = vi.fn();

    await installCdpNetworkObserver(first, { write: vi.fn() }, (value) => value, {
      onRawWebSocketFrame: firstObserver
    });
    await installCdpNetworkObserver(second, { write: vi.fn() }, (value) => value, {
      onRawWebSocketFrame: secondObserver
    });
    const payload = {
      requestId: "socket-1",
      response: { payloadData: '421["get","api/camera/thumbnail","raw-camera-uuid",{}]', opcode: 1 }
    };

    await first.emit("Network.webSocketFrameSent", payload);
    await second.emit("Network.webSocketFrameSent", payload);

    const firstConnection = firstObserver.mock.calls[0]?.[2];
    const secondConnection = secondObserver.mock.calls[0]?.[2];
    expect(firstConnection).toMatch(/:socket-1$/u);
    expect(secondConnection).toMatch(/:socket-1$/u);
    expect(firstConnection).not.toBe(secondConnection);
  });

  test("offers raw CDP text websocket frames only to the explicit in-memory observer before sanitization", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const onRawWebSocketFrame = vi.fn();

    await installCdpNetworkObserver(session, { write }, () => ({ redacted: true }), {
      onRawWebSocketFrame
    });
    await session.emit("Network.webSocketFrameSent", {
      requestId: "socket-1",
      response: {
        payloadData:
          '421["get","api/camera/thumbnail","raw-camera-uuid",{"token":"secret"}]',
        opcode: 1
      }
    });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "socket-1",
      response: { payloadData: "raw-binary-value", opcode: 2 }
    });

    expect(onRawWebSocketFrame).toHaveBeenCalledOnce();
    expect(onRawWebSocketFrame).toHaveBeenCalledWith(
      "sent",
      '421["get","api/camera/thumbnail","raw-camera-uuid",{"token":"secret"}]',
      expect.stringMatching(/:socket-1$/u)
    );
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/raw-camera-uuid|secret/);
  });

  test("reports only tracked SmartThings Socket.IO closes to the recovery observer", async () => {
    const session = new FakeSession();
    const onSmartThingsWebSocketClose = vi.fn();
    await installCdpNetworkObserver(session, { write: vi.fn() }, (value) => value, {
      onSmartThingsWebSocketClose
    });

    await session.emit("Network.webSocketCreated", {
      requestId: "smartthings-socket",
      url: "wss://my.smartthings.com/socket.io/?EIO=4&transport=websocket"
    });
    await session.emit("Network.webSocketCreated", {
      requestId: "other-socket",
      url: "wss://example.test/socket.io/"
    });
    await session.emit("Network.webSocketClosed", { requestId: "smartthings-socket" });
    await session.emit("Network.webSocketClosed", { requestId: "other-socket" });

    expect(onSmartThingsWebSocketClose).toHaveBeenCalledOnce();
    expect(onSmartThingsWebSocketClose).toHaveBeenCalledWith(
      "wss://my.smartthings.com/socket.io/?EIO=4&transport=websocket",
      expect.stringMatching(/:smartthings-socket$/u)
    );
  });

  test("reports liveness frames only for the tracked SmartThings Socket.IO transport", async () => {
    const session = new FakeSession();
    const onSmartThingsWebSocketFrame = vi.fn();
    await installCdpNetworkObserver(session, { write: vi.fn() }, (value) => value, {
      onSmartThingsWebSocketFrame
    });
    await session.emit("Network.webSocketCreated", {
      requestId: "smartthings-socket",
      url: "wss://my.smartthings.com/socket.io/?EIO=4&transport=websocket"
    });
    await session.emit("Network.webSocketCreated", {
      requestId: "other-socket",
      url: "wss://example.test/socket.io/"
    });

    await session.emit("Network.webSocketFrameReceived", {
      requestId: "smartthings-socket",
      response: { payloadData: "2", opcode: 1 }
    });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "other-socket",
      response: { payloadData: "unrelated", opcode: 1 }
    });

    expect(onSmartThingsWebSocketFrame).toHaveBeenCalledOnce();
    expect(onSmartThingsWebSocketFrame).toHaveBeenCalledWith(
      "received",
      "wss://my.smartthings.com/socket.io/?EIO=4&transport=websocket",
      expect.stringMatching(/:smartthings-socket$/u)
    );
  });

  test("redacts CDP opcode-1 websocket payloadData before byte bounding and persistence", async () => {
    await withPersistedCaptures(async (store, redact) => {
      const session = new FakeSession();
      const payloadData =
        '{"token":"secret-super-sensitive-suffix","locationId":"raw-location-001","deviceId":"raw-device-001"}';

      await installCdpNetworkObserver(session, store, redact, { responseBodyLimitBytes: 18 });
      await session.emit("Network.webSocketFrameReceived", {
        requestId: "1",
        response: { payloadData, opcode: 1 }
      });

      const rows = store.listRecent(5);
      const persisted = JSON.stringify(rows);
      expect(persisted).not.toContain("secret");
      expect(persisted).not.toContain("super-sensitive-suffix");
      expect(persisted).not.toContain("raw-location-001");
      expect(persisted).not.toContain("raw-device-001");

      const framePayload = JSON.parse(rows[0]?.payload ?? "{}") as {
        payload?: { response?: { byteLength?: number; truncated?: boolean } };
      };
      expect(framePayload.payload?.response).toMatchObject({
        byteLength: Buffer.byteLength(payloadData, "utf8"),
        truncated: true
      });
    });
  });

  test("bounds EventSource data by UTF-8 bytes", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const redact = vi.fn((value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("raw-location", "loc_001").replaceAll("secret", "[REDACTED]"))
    );

    const data = "가나다 raw-location secret-tail";

    await installCdpNetworkObserver(session, { write }, redact, { responseBodyLimitBytes: 5 });
    await session.emit("Network.eventSourceMessageReceived", {
      requestId: "2",
      eventName: "message",
      data
    });

    const eventRecord = write.mock.calls.find(([record]) => record.source === "cdp-eventsource")?.[0];
    expect(eventRecord.payload).toMatchObject({
      requestId: "2",
      eventName: "message",
      data: "가",
      byteLength: Buffer.byteLength(data, "utf8"),
      truncated: true
    });
    expect(JSON.stringify(eventRecord.payload)).not.toMatch(/raw-location|secret-tail/);
  });

  test("redacts EventSource data before byte bounding and persistence", async () => {
    await withPersistedCaptures(async (store, redact) => {
      const session = new FakeSession();
      const data =
        '{"token":"secret-super-sensitive-suffix","locationId":"raw-location-001","deviceId":"raw-device-001"}';

      await installCdpNetworkObserver(session, store, redact, { responseBodyLimitBytes: 18 });
      await session.emit("Network.eventSourceMessageReceived", {
        requestId: "2",
        eventName: "message",
        data
      });

      const rows = store.listRecent(5);
      const persisted = JSON.stringify(rows);
      expect(persisted).not.toContain("secret");
      expect(persisted).not.toContain("super-sensitive-suffix");
      expect(persisted).not.toContain("raw-location-001");
      expect(persisted).not.toContain("raw-device-001");

      const eventPayload = JSON.parse(rows[0]?.payload ?? "{}") as { byteLength?: number; truncated?: boolean };
      expect(eventPayload).toMatchObject({
        byteLength: Buffer.byteLength(data, "utf8"),
        truncated: true
      });
    });
  });

  test("bounds textual XHR and fetch response bodies by UTF-8 bytes", async () => {
    const session = new FakeSession();
    session.bodyResult = { body: "가나다", base64Encoded: false };
    const write = vi.fn();

    await installCdpNetworkObserver(session, { write }, (value) => value, { responseBodyLimitBytes: 5 });
    await session.emit("Network.responseReceived", {
      requestId: "xhr-1",
      response: { mimeType: "application/json", url: "https://example.test/state" },
      type: "XHR"
    });
    await session.emit("Network.loadingFinished", { requestId: "xhr-1" });
    await session.emit("Network.responseReceived", {
      requestId: "fetch-1",
      response: { mimeType: "text/plain", url: "https://example.test/fetch" },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "fetch-1" });

    const bodies = write.mock.calls
      .map(([record]) => record)
      .filter((record) => record.source === "cdp-response-body")
      .map((record) => record.payload);
    expect(bodies).toHaveLength(2);
    expect(bodies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: "xhr-1", body: "가", byteLength: 9, truncated: true }),
        expect.objectContaining({ requestId: "fetch-1", body: "가", byteLength: 9, truncated: true })
      ])
    );
  });

  test("emits only same-origin advanced device snapshots through the explicit observer", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    const body = {
      items: [
        {
          deviceId: "raw-device-001",
          label: "Sensor",
          presentationId: "motion_sensor_1"
        }
      ]
    };
    session.bodyResult = { body: JSON.stringify(body), base64Encoded: false };
    const redact = vi.fn((value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("raw-device-001", "dev_001"))
    );

    await installCdpNetworkObserver(session, { write }, redact, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "advanced-devices",
      request: { method: "GET" }
    });
    await session.emit("Network.responseReceived", {
      requestId: "advanced-devices",
      response: {
        mimeType: "application/json",
        url:
          "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true&includeHealth=true"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "advanced-devices" });

    expect(advanced).toHaveBeenCalledOnce();
    expect(advanced).toHaveBeenCalledWith(
      { items: [expect.objectContaining({ deviceId: "dev_001" })] },
      "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true&includeHealth=true"
    );
    expect(JSON.stringify(advanced.mock.calls)).not.toContain("raw-device-001");
  });

  test("without diagnostics reads back only Advanced device snapshots and keeps live frames", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({ items: [{ deviceId: "raw-device-001", label: "Sensor" }] }),
      base64Encoded: false
    };
    const redact = vi.fn((value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("raw-device-001", "dev_001"))
    );
    const advancedUrl = "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true";

    await installCdpNetworkObserver(session, { write, retainsDiagnostics: () => false }, redact, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "state",
      request: { method: "GET", url: "https://example.test/state" }
    });
    await session.emit("Network.responseReceived", {
      requestId: "state",
      response: { mimeType: "application/json", url: "https://example.test/state" },
      type: "XHR"
    });
    await session.emit("Network.loadingFinished", { requestId: "state" });
    await session.emit("Network.requestWillBeSent", {
      requestId: "advanced-devices",
      request: { method: "GET", url: advancedUrl }
    });
    await session.emit("Network.responseReceived", {
      requestId: "advanced-devices",
      response: { mimeType: "application/json", url: advancedUrl },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "advanced-devices" });
    await session.emit("Network.webSocketFrameReceived", {
      requestId: "ws",
      response: { payloadData: '42["event"]', opcode: 1 }
    });

    expect(session.send).toHaveBeenCalledWith(
      "Network.enable",
      expect.objectContaining({ maxTotalBufferSize: expect.any(Number), maxResourceBufferSize: expect.any(Number) })
    );
    const bodyReads = session.send.mock.calls.filter(([method]) => method === "Network.getResponseBody");
    expect(bodyReads).toEqual([["Network.getResponseBody", { requestId: "advanced-devices" }]]);
    expect(advanced).toHaveBeenCalledOnce();
    expect(advanced).toHaveBeenCalledWith({ items: [expect.objectContaining({ deviceId: "dev_001" })] }, advancedUrl);
    expect(write.mock.calls.map(([record]) => record.source)).toEqual(["cdp-websocket-frame"]);
  });

  test("leaves the bridge's own Advanced inventory response to the reconcile that requested it", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    const raw = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({ items: [{ deviceId: "raw-device-001", label: "Sensor" }] }),
      base64Encoded: false
    };
    let ownLoad = true;
    const advancedUrl = "https://my.smartthings.com/advanced/cupcake-api/api/devices?limit=200";
    const emitDevices = async (requestId: string) => {
      await session.emit("Network.requestWillBeSent", {
        requestId,
        request: { method: "GET", url: advancedUrl }
      });
      await session.emit("Network.responseReceived", {
        requestId,
        response: { mimeType: "application/json", url: advancedUrl },
        type: "Fetch"
      });
      // The bridge's request may settle before Chromium reports loadingFinished.
      ownLoad = false;
      await session.emit("Network.loadingFinished", { requestId });
    };

    await installCdpNetworkObserver(
      session,
      { write, retainsDiagnostics: () => false, isOwnAdvancedInventoryLoadInFlight: () => ownLoad },
      (value) => value,
      { onSmartThingsAdvancedDeviceSnapshot: advanced, onRawSmartThingsAdvancedDeviceSnapshot: raw }
    );
    await emitDevices("own");

    expect(session.send).not.toHaveBeenCalledWith("Network.getResponseBody", expect.anything());
    expect(advanced).not.toHaveBeenCalled();
    expect(raw).not.toHaveBeenCalled();

    await emitDevices("page");

    expect(advanced).toHaveBeenCalledOnce();
    expect(raw).toHaveBeenCalledOnce();
  });

  test("keeps the bridge's own Advanced inventory body in the debug log without merging it twice", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    session.bodyResult = { body: JSON.stringify({ items: [] }), base64Encoded: false };
    const advancedUrl = "https://my.smartthings.com/advanced/cupcake-api/api/devices?limit=200";

    await installCdpNetworkObserver(
      session,
      { write, retainsDiagnostics: () => true, isOwnAdvancedInventoryLoadInFlight: () => true },
      (value) => value,
      { onSmartThingsAdvancedDeviceSnapshot: advanced }
    );
    await session.emit("Network.requestWillBeSent", {
      requestId: "own",
      request: { method: "GET", url: advancedUrl }
    });
    await session.emit("Network.responseReceived", {
      requestId: "own",
      response: { mimeType: "application/json", url: advancedUrl },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "own" });

    expect(session.send).toHaveBeenCalledWith("Network.enable");
    expect(advanced).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ source: "cdp-response-body" }));
  });

  test("offers raw Advanced snapshots only to the explicit in-memory observer before sanitization", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    const rawAdvanced = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({
        items: [
          {
            deviceId: "raw-window-device",
            components: [{ id: "main", capabilities: [{ id: "refresh" }] }]
          }
        ]
      }),
      base64Encoded: false
    };
    const redact = vi.fn((value: unknown) =>
      JSON.parse(
        JSON.stringify(value)
          .replaceAll("raw-window-device", "dev_window")
          .replaceAll('"main"', '"identifier_main"')
          .replaceAll('"refresh"', '"identifier_refresh"')
      )
    );

    await installCdpNetworkObserver(session, { write }, redact, {
      onRawSmartThingsAdvancedDeviceSnapshot: rawAdvanced,
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "advanced-refresh",
      request: { method: "GET" }
    });
    await session.emit("Network.responseReceived", {
      requestId: "advanced-refresh",
      response: {
        mimeType: "application/json",
        url: "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "advanced-refresh" });

    expect(rawAdvanced).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ deviceId: "raw-window-device" })]
      })
    );
    expect(advanced).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [expect.objectContaining({ deviceId: "dev_window" })]
      }),
      expect.stringContaining("/advanced/cupcake-api/api/devices")
    );
    expect(JSON.stringify(advanced.mock.calls)).not.toContain("raw-window-device");
    expect(JSON.stringify(write.mock.calls)).not.toContain("raw-window-device");
  });

  test("emits same-origin Advanced hub device snapshots for read-only enrichment", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({ items: [{ deviceId: "dev_001", type: "HUB" }] }),
      base64Encoded: false
    };

    await installCdpNetworkObserver(session, { write }, (value) => value, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "advanced-hub-devices",
      request: { method: "GET" }
    });
    await session.emit("Network.responseReceived", {
      requestId: "advanced-hub-devices",
      response: {
        mimeType: "application/json",
        url: "https://my.smartthings.com/advanced/cupcake-api/api/devices?type=HUB"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "advanced-hub-devices" });

    expect(advanced).toHaveBeenCalledOnce();
    expect(advanced).toHaveBeenCalledWith(
      { items: [{ deviceId: "dev_001", type: "HUB" }] },
      "https://my.smartthings.com/advanced/cupcake-api/api/devices?type=HUB"
    );
  });

  test("does not emit non-get advanced requests or non-SmartThings response bodies", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({ items: [{ deviceId: "dev_001" }] }),
      base64Encoded: false
    };

    await installCdpNetworkObserver(session, { write }, (value) => value, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    for (const [requestId, method, url] of [
      [
        "post",
        "POST",
        "https://my.smartthings.com/advanced/cupcake-api/api/devices?type=HUB"
      ],
      ["other", "GET", "https://example.test/advanced/cupcake-api/api/devices"]
    ] as const) {
      await session.emit("Network.requestWillBeSent", {
        requestId,
        request: { method }
      });
      await session.emit("Network.responseReceived", {
        requestId,
        response: { mimeType: "application/json", url },
        type: "Fetch"
      });
      await session.emit("Network.loadingFinished", { requestId });
    }

    expect(advanced).not.toHaveBeenCalled();
  });

  test("does not parse oversized advanced device snapshots", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    const payload = `${" ".repeat(16 * 1024 * 1024)}x`;
    session.bodyResult = { body: payload, base64Encoded: false };

    await installCdpNetworkObserver(session, { write }, (value) => value, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "advanced-oversized",
      request: { method: "GET" }
    });
    await session.emit("Network.responseReceived", {
      requestId: "advanced-oversized",
      response: {
        mimeType: "application/json",
        url: "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "advanced-oversized" });

    expect(advanced).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ source: "cdp-response-body" }));
  });

  test("does not reuse stale request methods from untracked or failed requests", async () => {
    const session = new FakeSession();
    const write = vi.fn();
    const advanced = vi.fn();
    session.bodyResult = {
      body: JSON.stringify({ items: [{ deviceId: "dev_001" }] }),
      base64Encoded: false
    };

    await installCdpNetworkObserver(session, { write }, (value) => value, {
      onSmartThingsAdvancedDeviceSnapshot: advanced
    });
    await session.emit("Network.requestWillBeSent", {
      requestId: "reused-id",
      request: { method: "GET" }
    });
    await session.emit("Network.loadingFinished", { requestId: "reused-id" });
    await session.emit("Network.responseReceived", {
      requestId: "reused-id",
      response: {
        mimeType: "application/json",
        url: "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "reused-id" });

    await session.emit("Network.requestWillBeSent", {
      requestId: "failed-id",
      request: { method: "GET" }
    });
    await session.emit("Network.loadingFailed", { requestId: "failed-id" });
    await session.emit("Network.responseReceived", {
      requestId: "failed-id",
      response: {
        mimeType: "application/json",
        url: "https://my.smartthings.com/advanced/cupcake-api/api/devices?includeStatus=true"
      },
      type: "Fetch"
    });
    await session.emit("Network.loadingFinished", { requestId: "failed-id" });

    expect(advanced).not.toHaveBeenCalled();
  });

  test("redacts XHR and fetch bodies before byte bounding and persistence", async () => {
    await withPersistedCaptures(async (store, redact) => {
      const session = new FakeSession();
      const body =
        '{"token":"secret-super-sensitive-suffix","locationId":"raw-location-001","deviceId":"raw-device-001"}';
      session.bodyResult = { body, base64Encoded: false };

      await installCdpNetworkObserver(session, store, redact, { responseBodyLimitBytes: 18 });
      for (const requestId of ["xhr-1", "fetch-1"]) {
        await session.emit("Network.responseReceived", {
          requestId,
          response: { mimeType: "application/json", url: `https://example.test/${requestId}` },
          type: requestId.startsWith("xhr") ? "XHR" : "Fetch"
        });
        await session.emit("Network.loadingFinished", { requestId });
      }

      const rows = store.listRecent(5);
      const persisted = JSON.stringify(rows);
      expect(persisted).not.toContain("secret");
      expect(persisted).not.toContain("super-sensitive-suffix");
      expect(persisted).not.toContain("raw-location-001");
      expect(persisted).not.toContain("raw-device-001");

      const bodyPayloads = rows
        .filter((row) => row.source === "cdp-response-body")
        .map((row) => JSON.parse(row.payload) as { byteLength?: number; truncated?: boolean });
      expect(bodyPayloads).toHaveLength(2);
      expect(bodyPayloads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ byteLength: Buffer.byteLength(body, "utf8"), truncated: true }),
          expect.objectContaining({ byteLength: Buffer.byteLength(body, "utf8"), truncated: true })
        ])
      );
    });
  });

  test("records generic body-unavailable metadata when getResponseBody fails", async () => {
    const session = new FakeSession();
    session.bodyResult = new Error("token=secret raw-location stack details");
    const write = vi.fn();

    await installCdpNetworkObserver(session, { write }, (value) => value);
    await session.emit("Network.responseReceived", {
      requestId: "3",
      response: { mimeType: "application/json", url: "https://example.test/state" },
      type: "XHR"
    });
    await expect(session.emit("Network.loadingFinished", { requestId: "3" })).resolves.toBeUndefined();

    const bodyRecord = write.mock.calls.find(([record]) => record.source === "cdp-response-body")?.[0];
    expect(bodyRecord.payload).toMatchObject({
      requestId: "3",
      bodyUnavailable: true,
      error: "response body unavailable"
    });
    expect(JSON.stringify(bodyRecord.payload)).not.toMatch(/secret|raw-location|stack details/);
  });
});
