// @vitest-environment jsdom
/**
 * Issue #236 phase 1: isolated iframe host and structured-clone API bridge.
 *
 * Covers:
 *  - message origin / source / channel validation;
 *  - capability whitelist derived from manifest permissions (ADR-0008 seam);
 *  - structured-clone request/response correlation and timeout;
 *  - no host window, vault, adapter, fetch, XHR, clipboard or privileged geode
 *    object crossing into the frame;
 *  - opt-in coexistence with the existing in-process loading path.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSandboxDocument,
  isAllowedSandboxOrigin,
  parseSandboxEnvelope,
  SandboxHost,
  SandboxProtocolError,
  SandboxTimeoutError,
  SANDBOX_EVENT_WHITELIST,
  SANDBOX_MESSAGE_TYPE,
  isAllowedSandboxEvent,
  sandboxIdPrefix,
  type SandboxCoreServices,
  type SandboxEnvelope,
  type SandboxHostOptions,
} from "@core/pluginSandbox";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import type { PluginPermission } from "@core/pluginPermissions";
import { PluginManager, type AppHandle } from "@core/plugins";
import type { HttpRequestParams, HttpResponseData } from "@core/net";

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

interface ServiceSpies {
  readVaultFile: ReturnType<typeof vi.fn>;
  writeVaultFile: ReturnType<typeof vi.fn>;
  requestUrl: ReturnType<typeof vi.fn>;
  clipboardWriteText: ReturnType<typeof vi.fn>;
  registerCommand: ReturnType<typeof vi.fn>;
  unregisterCommand: ReturnType<typeof vi.fn>;
  setStatusBarItem: ReturnType<typeof vi.fn>;
  removeStatusBarItem: ReturnType<typeof vi.fn>;
  listVaultFiles: ReturnType<typeof vi.fn>;
  subscribeEvent: ReturnType<typeof vi.fn>;
}

function makeServices(): SandboxCoreServices & ServiceSpies {
  return {
    readVaultFile: vi.fn(async (path: string) => `read:${path}`),
    writeVaultFile: vi.fn(async () => {}),
    requestUrl: vi.fn(async (params: HttpRequestParams): Promise<HttpResponseData> => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      bodyBase64: btoa(params.url),
    })),
    clipboardWriteText: vi.fn(async () => {}),
    registerCommand: vi.fn(() => () => undefined),
    unregisterCommand: vi.fn(),
    setStatusBarItem: vi.fn(),
    removeStatusBarItem: vi.fn(),
    listVaultFiles: vi.fn(async () => ["a.adoc", "notes/b.adoc"]),
    subscribeEvent: vi.fn(() => () => undefined),
  };
}

interface Harness {
  host: SandboxHost;
  services: SandboxCoreServices & ServiceSpies;
  denied: CapabilityDeniedError[];
  rejected: string[];
  outgoing: SandboxEnvelope[];
  postToGuest: ReturnType<typeof vi.spyOn>;
}

function makeHost(
  declaredPermissions: readonly PluginPermission[] | undefined = [],
  extra: Partial<SandboxHostOptions> = {},
): Harness {
  const services = makeServices();
  const denied: CapabilityDeniedError[] = [];
  const rejected: string[] = [];
  const host = new SandboxHost({
    pluginId: "third-party.note-tool",
    declaredPermissions,
    services,
    channel: "test-channel",
    timeoutMs: 30,
    onDenied: (err) => denied.push(err),
    onRejected: (reason) => rejected.push(reason),
    ...extra,
  });
  host.start();
  const outgoing: SandboxEnvelope[] = [];
  const child = host.iframe.contentWindow;
  if (!child) throw new Error("jsdom iframe has no contentWindow");
  const postToGuest = vi.spyOn(child, "postMessage").mockImplementation(((
    data: unknown,
  ) => {
    outgoing.push(data as SandboxEnvelope);
  }) as typeof child.postMessage);
  return { host, services, denied, rejected, outgoing, postToGuest };
}

function guestRequest(
  harness: Harness,
  id: string,
  method: string,
  params?: unknown,
): Promise<void> {
  const child = harness.host.iframe.contentWindow;
  if (!child) throw new Error("missing child window");
  const envelope: SandboxEnvelope = {
    type: SANDBOX_MESSAGE_TYPE,
    channel: harness.host.channel,
    id,
    direction: "request",
    method,
    params,
  };
  return harness.host.handleMessage(
    new MessageEvent("message", { origin: "null", source: child, data: envelope }),
  );
}

function guestResponse(harness: Harness, envelope: SandboxEnvelope): Promise<void> {
  const child = harness.host.iframe.contentWindow;
  if (!child) throw new Error("missing child window");
  return harness.host.handleMessage(
    new MessageEvent("message", { origin: "null", source: child, data: envelope }),
  );
}

afterEach(() => {
  mocks.httpRequest.mockReset();
  document.body.innerHTML = "";
});

describe("origin and channel validation", () => {
  it("accepts only exact origins and never a wildcard", () => {
    expect(isAllowedSandboxOrigin("null", "null")).toBe(true);
    expect(isAllowedSandboxOrigin("https://example.com", "https://example.com")).toBe(true);
    expect(isAllowedSandboxOrigin("https://example.com:8443", "https://example.com:8443")).toBe(true);
    expect(isAllowedSandboxOrigin("https://example.com/evil", "https://example.com")).toBe(false);
    expect(isAllowedSandboxOrigin("https://example.com", "null")).toBe(false);
    expect(isAllowedSandboxOrigin("null", "*")).toBe(false);
    expect(isAllowedSandboxOrigin("https://evil.test", "https://example.com")).toBe(false);
    expect(() => new SandboxHost({
      pluginId: "x",
      declaredPermissions: [],
      services: makeServices(),
      expectedOrigin: "*",
    })).toThrow(SandboxProtocolError);
  });

  it("rejects events from another window, another origin or another channel", async () => {
    const h = makeHost(["vault.read"]);
    const otherWindow = document.createElement("iframe");
    document.body.appendChild(otherWindow);
    const valid: SandboxEnvelope = {
      type: SANDBOX_MESSAGE_TYPE,
      channel: h.host.channel,
      id: "g:1",
      direction: "request",
      method: "vault.read",
      params: { path: "a.adoc" },
    };
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: otherWindow.contentWindow,
      data: valid,
    }));
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "https://evil.test",
      source: h.host.iframe.contentWindow,
      data: valid,
    }));
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: h.host.iframe.contentWindow,
      data: { ...valid, channel: "forged" },
    }));
    expect(h.rejected).toEqual(["source", "origin", "channel"]);
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    expect(h.outgoing).toHaveLength(0);
    h.host.dispose();
    otherWindow.remove();
  });

  it("ignores unrelated page messages and other sandbox frames without polluting onRejected", async () => {
    const h = makeHost(["vault.read"]);
    const otherFrame = document.createElement("iframe");
    document.body.appendChild(otherFrame);
    const otherProtocol: SandboxEnvelope = {
      type: SANDBOX_MESSAGE_TYPE,
      channel: "some-other-sandbox-channel",
      id: "g:1",
      direction: "request",
      method: "vault.write",
      params: { path: "a.adoc", content: "x", fn: () => "not cloneable" },
    };
    await h.host.handleMessage(new MessageEvent("message", { origin: "null", data: "ping" }));
    await h.host.handleMessage(new MessageEvent("message", { origin: "null", data: { type: "other-app" } }));
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: otherFrame.contentWindow,
      data: otherProtocol,
    }));
    expect(h.rejected).toEqual([]);
    expect(h.outgoing).toHaveLength(0);
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    expect(parseSandboxEnvelope(otherProtocol, h.host.channel)).toBeNull();

    // A forged message targeting this instance's channel is still observable.
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: otherFrame.contentWindow,
      data: { ...otherProtocol, channel: h.host.channel },
    }));
    expect(h.rejected).toEqual(["source"]);
    h.host.dispose();
    otherFrame.remove();
  });

  it("records channel rather than payload for cross-channel non-cloneable messages", async () => {
    const h = makeHost();
    const child = h.host.iframe.contentWindow;
    if (!child) throw new Error("missing child window");
    await h.host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: child,
      data: {
        type: SANDBOX_MESSAGE_TYPE,
        channel: "foreign-channel",
        id: "g:1",
        direction: "request",
        method: "commands.register",
        params: { fn: () => "host" },
      },
    }));
    expect(h.rejected).toEqual(["channel"]);
    expect(h.outgoing).toHaveLength(0);
    h.host.dispose();
  });
});

describe("capability whitelist gating", () => {
  it("serves declared capabilities with structured-clone data", async () => {
    const h = makeHost(["vault.read", "vault.write", "network", "clipboard"]);
    await guestRequest(h, "g:1", "ready");
    expect(h.outgoing[0]).toMatchObject({
      ok: true,
      result: { effective: ["vault.read", "vault.write", "network", "clipboard"] },
    });

    await guestRequest(h, "g:2", "vault.read", { path: "notes/a.adoc" });
    expect(h.services.readVaultFile).toHaveBeenCalledWith("notes/a.adoc");
    expect(h.outgoing[1].result).toBe("read:notes/a.adoc");

    await guestRequest(h, "g:3", "vault.write", { path: "notes/a.adoc", content: "= Title" });
    expect(h.services.writeVaultFile).toHaveBeenCalledWith("notes/a.adoc", "= Title");

    await guestRequest(h, "g:4", "requestUrl", { url: "https://example.com/feed" });
    expect(h.services.requestUrl).toHaveBeenCalledWith({ url: "https://example.com/feed" });
    expect(h.outgoing[3].result).toMatchObject({ status: 200, bodyBase64: btoa("https://example.com/feed") });

    await guestRequest(h, "g:5", "clipboard.writeText", { text: "copied" });
    expect(h.services.clipboardWriteText).toHaveBeenCalledWith("copied");
    expect(h.denied).toHaveLength(0);
    h.host.dispose();
  });

  it("denies undeclared capabilities before any backend side effect", async () => {
    const h = makeHost(["vault.read"]);
    await guestRequest(h, "g:1", "vault.write", { path: "a.adoc", content: "x" });
    await guestRequest(h, "g:2", "requestUrl", { url: "https://example.com" });
    await guestRequest(h, "g:3", "clipboard.writeText", { text: "x" });
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    expect(h.services.requestUrl).not.toHaveBeenCalled();
    expect(h.services.clipboardWriteText).not.toHaveBeenCalled();
    expect(h.denied.map((e) => e.permission)).toEqual(["vault.write", "network", "clipboard"]);
    expect(h.outgoing.map((m) => m.error)).toEqual([
      { name: "CapabilityDeniedError", message: expect.stringContaining("vault.write") },
      { name: "CapabilityDeniedError", message: expect.stringContaining("network") },
      { name: "CapabilityDeniedError", message: expect.stringContaining("clipboard") },
    ]);
    expect(h.outgoing.every((m) => m.ok === false)).toBe(true);
    h.host.dispose();
  });

  it("gates each method by its declared permission and rejects unknown methods", async () => {
    const h = makeHost(["network"]);
    await guestRequest(h, "g:1", "vault.read", { path: "a.adoc" });
    await guestRequest(h, "g:2", "unknown.method", {});
    expect(h.outgoing[0]).toMatchObject({ ok: false, error: { name: "CapabilityDeniedError" } });
    expect(h.outgoing[1]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("rejects Object.prototype keys as protocol errors, never as capability denials", async () => {
    const h = makeHost([]);
    for (const [index, method] of ["toString", "constructor", "__proto__", "hasOwnProperty"].entries()) {
      await guestRequest(h, `g:${index + 1}`, method, {});
    }
    expect(h.outgoing.map((m) => m.error?.name)).toEqual([
      "SandboxProtocolError",
      "SandboxProtocolError",
      "SandboxProtocolError",
      "SandboxProtocolError",
    ]);
    expect(h.denied).toHaveLength(0);
    expect(Object.keys(h.services).every((key) =>
      (h.services[key] as unknown as ReturnType<typeof vi.fn>).mock.calls.length === 0,
    )).toBe(true);
    h.host.dispose();
  });
});

describe("structured clone and no raw-object leakage", () => {
  it("passes nested plain data only and refuses function-bearing payloads", async () => {
    const h = makeHost(["network"]);
    const params = { url: "https://example.com/x", headers: { "X-Test": "1" }, nested: [1, true, null] };
    await guestRequest(h, "g:1", "requestUrl", params);
    expect(h.services.requestUrl).toHaveBeenCalledWith(params);
    expect(h.outgoing[0].result).toMatchObject({ status: 200, headers: { "content-type": "text/plain" } });
    expect(parseSandboxEnvelope(h.outgoing[0])).not.toBeNull();

    expect(() => h.host.callGuest("ping", { fn: () => "host" })).toThrow(TypeError);
    expect(() => h.host.callGuest("ping", { el: document.createElement("div") })).toThrow(TypeError);
    expect(parseSandboxEnvelope({ ...h.outgoing[0], result: { fn: () => "host" } })).toBeNull();
    h.host.dispose();
  });

  it("refuses a non-cloneable handler result instead of leaking host references", async () => {
    const h = makeHost(["vault.read"]);
    h.services.readVaultFile.mockResolvedValueOnce({ raw: document.body } as unknown as string);
    await guestRequest(h, "g:1", "vault.read", { path: "a.adoc" });
    expect(h.outgoing[0].ok).toBe(false);
    expect(h.outgoing[0].error?.name).toBe("TypeError");
    h.host.dispose();
  });

  it("creates an opaque-origin frame with restrictive CSP and a narrow guest facade", () => {
    const h = makeHost();
    expect(h.host.iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(h.host.iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const srcdoc = h.host.iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain("script-src 'unsafe-inline'");
    expect(srcdoc).not.toContain("'unsafe-eval'");
    expect(srcdoc).toContain("Object.freeze({ call: call })");
    expect(srcdoc).toContain("window.parent.postMessage");
    expect(buildSandboxDocument({ channel: "c", timeoutMs: 10, pluginSource: "</script><script>alert(1)</script>" }))
      .toContain("<\\/script>");
    h.host.dispose();
  });
});

describe("correlation, timeout and error handling", () => {
  it("correlates host-initiated calls by id and rejects on timeout", async () => {
    vi.useFakeTimers();
    try {
      const h = makeHost();
      const pending = h.host.callGuest("ping", { value: 7 }, 25);
      expect(h.outgoing[0]).toMatchObject({
        direction: "request",
        id: "h:1",
        method: "ping",
        params: { value: 7 },
      });
      await guestResponse(h, {
        type: SANDBOX_MESSAGE_TYPE,
        channel: h.host.channel,
        id: "h:1",
        direction: "response",
        ok: true,
        result: { pong: 7 },
      });
      await expect(pending).resolves.toEqual({ pong: 7 });

      const timedOut = h.host.callGuest("never-answered", {}, 25);
      const assertion = expect(timedOut).rejects.toThrow(SandboxTimeoutError);
      await vi.advanceTimersByTimeAsync(25);
      await assertion;
      h.host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates handler errors without leaking stack traces and rejects pending calls on dispose", async () => {
    const h = makeHost(["vault.read"]);
    h.services.readVaultFile.mockRejectedValueOnce(new Error("disk unavailable"));
    await guestRequest(h, "g:1", "vault.read", { path: "a.adoc" });
    expect(h.outgoing[0]).toMatchObject({
      ok: false,
      error: { name: "Error", message: "disk unavailable" },
    });
    expect(JSON.stringify(h.outgoing[0])).not.toContain("stack");

    const pending = h.host.callGuest("ping");
    const assertion = expect(pending).rejects.toThrow(SandboxProtocolError);
    h.host.dispose();
    await assertion;
    expect(() => h.host.start()).toThrow(SandboxProtocolError);
  });

  it("ignores messages before start() and after dispose()", async () => {
    const services = makeServices();
    const rejected: string[] = [];
    const host = new SandboxHost({
      pluginId: "unstarted",
      declaredPermissions: ["vault.read"],
      services,
      channel: "guard-channel",
      onRejected: (reason) => rejected.push(reason),
    });
    const envelope: SandboxEnvelope = {
      type: SANDBOX_MESSAGE_TYPE,
      channel: host.channel,
      id: "g:1",
      direction: "request",
      method: "vault.read",
      params: { path: "a.adoc" },
    };
    // An unattached iframe has no contentWindow in jsdom; the guard must drop
    // the message before any source/origin/handler work regardless.
    await host.handleMessage(new MessageEvent("message", { origin: "null", data: envelope }));
    expect(rejected).toEqual(["not-started"]);
    expect(services.readVaultFile).not.toHaveBeenCalled();

    host.start();
    const child = host.iframe.contentWindow;
    if (!child) throw new Error("missing child window");
    const postToGuest = vi.spyOn(child, "postMessage").mockImplementation((() => {}) as typeof child.postMessage);
    const event = new MessageEvent("message", { origin: "null", source: child, data: envelope });
    await host.handleMessage(event);
    expect(services.readVaultFile).toHaveBeenCalledWith("a.adoc");
    expect(postToGuest).toHaveBeenCalledTimes(1);

    host.dispose();
    await host.handleMessage(event);
    expect(rejected).toEqual(["not-started", "not-started"]);
    expect(services.readVaultFile).toHaveBeenCalledTimes(1);
    expect(postToGuest).toHaveBeenCalledTimes(1);
  });
});

describe("opt-in coexistence with the in-process path", () => {
  function makeManager() {
    const vault = {
      read: vi.fn(async () => "vault content"),
      modify: vi.fn(async () => {}),
      adapter: { listPluginFiles: vi.fn(async () => [{ name: "p.js", content: "geode.registerPlugin({id:'p',name:'P',onload(){}})" }]), getVaultPath: () => "/tmp/vault" },
    };
    const register = vi.fn(() => () => undefined);
    const app = {
      vault,
      metadata: {},
      workspace: {},
      commands: { register },
      events: { on: () => () => undefined },
      documents: {},
    } as unknown as Omit<AppHandle, "ui">;
    return { manager: new PluginManager(app), vault, register };
  }

  it("keeps default external loading in-process without creating any iframe", async () => {
    const { manager, vault } = makeManager();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation((key: string) =>
      key === "geode.plugins.trusted.v1" ? JSON.stringify({ "/tmp/vault": ["p.js@deadbeef"] }) : null,
    );
    await manager.loadExternal(vault as unknown as Parameters<typeof manager.loadExternal>[0]);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(manager.getIssues()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("gates an opted-in sandboxed external plugin by its manifest permissions", async () => {
    const { manager, vault } = makeManager();
    const denied: CapabilityDeniedError[] = [];
    const host = manager.loadSandboxedExternal(
      {
        name: "p.js",
        content: "geode.call('vault.read', { path: 'a.adoc' });",
        permissions: ["vault.read", "unknown.capability"],
      },
      { onDenied: (err) => denied.push(err) },
    );
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(host.effective).toEqual(new Set(["vault.read"]));
    expect(vault.read).not.toHaveBeenCalled();
    host.dispose();
  });
});

interface GuestFacade {
  call(method: string, params?: unknown): Promise<unknown>;
  registerCommand(
    id: string,
    handler: (params?: unknown) => unknown | Promise<unknown>,
    meta?: Record<string, unknown>,
  ): Promise<{ unregister(): Promise<void> }>;
  unregisterCommand(id: string): Promise<void>;
  onEvent(event: string, handler: (payload: unknown) => void): Promise<string>;
  offEvent(id: string): Promise<void>;
}

interface GuestHarness {
  geode: GuestFacade;
  posted: SandboxEnvelope[];
  deliver(data: SandboxEnvelope): void;
}

/** Run the generated bootstrap in an isolated scope sharing this realm's data types. */
function startGuest(channel: string, timeoutMs = 30): GuestHarness {
  const srcdoc = buildSandboxDocument({ channel, timeoutMs });
  const match = /<body><script>([\s\S]*?)<\/script>/.exec(srcdoc);
  if (!match) throw new Error("bootstrap script not found");
  const posted: SandboxEnvelope[] = [];
  let onMessage: ((event: { source: unknown; data: unknown }) => void) | undefined;
  const fakeParent = { postMessage: (data: unknown) => { posted.push(data as SandboxEnvelope); } };
  const fakeWindow = {
    parent: fakeParent,
    addEventListener: (
      type: string,
      cb: (event: { source: unknown; data: unknown }) => void,
    ) => {
      if (type === "message") onMessage = cb;
    },
  };
  const scope: Record<string, unknown> = {};
  const run = new Function("window", "globalThis", match[1]) as (
    win: unknown,
    globals: unknown,
  ) => void;
  run(fakeWindow, scope);
  return {
    geode: scope["geode"] as GuestFacade,
    posted,
    deliver(data: SandboxEnvelope) {
      if (!onMessage) throw new Error("guest message listener missing");
      onMessage({ source: fakeParent, data });
    },
  };
}

describe("command, status bar and read-only vault RPC facade", () => {
  const prefix = sandboxIdPrefix("third-party.note-tool");

  it("registers and unregisters commands through narrow callbacks only", async () => {
    const h = makeHost(["vault.read"]);
    await guestRequest(h, "g:1", "commands.register", {
      id: "note.info",
      name: "Note info",
      hotkey: "Mod+I",
      requiredPermission: "vault.read",
    });
    expect(h.outgoing[0]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.registerCommand).not.toHaveBeenCalled();

    await guestRequest(h, "g:2", "commands.register", {
      id: "note.info",
      name: "Note info",
      requiredPermission: "vault.read",
    });
    expect(h.outgoing[1]).toMatchObject({ ok: true, result: { id: "note.info" } });
    expect(h.services.registerCommand).toHaveBeenCalledTimes(1);
    const [id, meta] = h.services.registerCommand.mock.calls[0] as [string, Record<string, unknown>];
    expect(id).toBe(`${prefix}note.info`);
    expect(h.host.scopeSandboxId("note.info")).toBe(`${prefix}note.info`);
    expect(meta).toEqual({ name: "Note info" });
    expect(Object.hasOwn(meta, "hotkey")).toBe(false);
    expect(Object.values(meta).every((v) => typeof v !== "function")).toBe(true);
    expect(h.denied).toHaveLength(0);

    await guestRequest(h, "g:3", "commands.unregister", { id: "note.info" });
    expect(h.outgoing[2]).toMatchObject({ ok: true, result: null });
    expect(h.services.unregisterCommand).not.toHaveBeenCalled();
    await expect(h.host.invokeGuestCommand("note.info")).rejects.toThrow(SandboxProtocolError);
    h.host.dispose();
  });

  it("namespaces every command and status bar id and rejects reserved prefixes", async () => {
    const h = makeHost();
    for (const [index, id] of ["sandbox:host:cmd", "SANDBOX:other:cmd", "bad..id", "x\ny"].entries()) {
      await guestRequest(h, `g:${index + 1}`, "commands.register", { id, name: "Bad" });
      expect(h.outgoing[index]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    }
    expect(h.services.registerCommand).not.toHaveBeenCalled();

    await guestRequest(h, "g:5", "statusBar.setText", { id: "sandbox:host:status", text: "x" });
    expect(h.outgoing[4]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.setStatusBarItem).not.toHaveBeenCalled();

    await guestRequest(h, "g:6", "commands.register", { id: "note.info", name: "Note info" });
    await guestRequest(h, "g:7", "commands.unregister", { id: `${prefix}note.info` });
    expect(h.outgoing[6]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.registerCommand).toHaveBeenCalledTimes(1);

    const other = new SandboxHost({
      pluginId: "third-party:note-tool",
      declaredPermissions: [],
      services: makeServices(),
      channel: "other-channel",
    });
    other.start();
    expect(other.scopeSandboxId("note.info")).toBe("sandbox:third-party%3Anote-tool:note.info");
    expect(other.scopeSandboxId("note.info")).not.toBe(h.host.scopeSandboxId("note.info"));
    other.dispose();
    h.host.dispose();
  });

  it("falls back to unregisterCommand with the scoped id when no disposer is returned", async () => {
    const h = makeHost();
    h.services.registerCommand.mockReturnValueOnce(undefined);
    await guestRequest(h, "g:1", "commands.register", { id: "plain", name: "Plain" });
    await guestRequest(h, "g:2", "commands.unregister", { id: "plain" });
    expect(h.services.unregisterCommand).toHaveBeenCalledWith(`${prefix}plain`);
    h.host.dispose();
  });

  it("invokes a registered guest command with cloned params and correlated response", async () => {
    const h = makeHost(["vault.read"]);
    await guestRequest(h, "g:1", "commands.register", {
      id: "note.info",
      name: "Note info",
      requiredPermission: "vault.read",
    });
    const pending = h.host.invokeGuestCommand("note.info", { path: "a.adoc", nested: [1, true] });
    expect(h.outgoing[1]).toMatchObject({
      direction: "request",
      id: "h:1",
      method: "command.invoke",
      params: { id: "note.info", params: { path: "a.adoc", nested: [1, true] } },
    });
    expect(parseSandboxEnvelope(h.outgoing[1])).not.toBeNull();
    await guestResponse(h, {
      type: SANDBOX_MESSAGE_TYPE,
      channel: h.host.channel,
      id: "h:1",
      direction: "response",
      ok: true,
      result: { lines: 3, title: "A" },
    });
    await expect(pending).resolves.toEqual({ lines: 3, title: "A" });
    h.host.dispose();
  });

  it("denies command registration that requires an undeclared capability before entering the host table", async () => {
    const h = makeHost([]);
    await guestRequest(h, "g:1", "commands.register", {
      id: "note.info",
      name: "Note info",
      requiredPermission: "vault.read",
    });
    expect(h.outgoing[0]).toMatchObject({
      ok: false,
      error: { name: "CapabilityDeniedError" },
    });
    expect(h.denied.map((e) => e.permission)).toEqual(["vault.read"]);
    expect(h.services.registerCommand).not.toHaveBeenCalled();
    await expect(h.host.invokeGuestCommand("note.info", { path: "a.adoc" }))
      .rejects.toThrow(SandboxProtocolError);
    expect(h.outgoing.some((m) => m.method === "command.invoke")).toBe(false);
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("requires invokeGuestCommand for command.invoke so callGuest cannot bypass the capability gate", async () => {
    const h = makeHost(["vault.read"]);
    await expect(h.host.callGuest("command.invoke", { id: "note.info" }))
      .rejects.toThrow(SandboxProtocolError);
    expect(h.outgoing).toHaveLength(0);

    await guestRequest(h, "g:1", "commands.register", {
      id: "note.info",
      name: "Note info",
      requiredPermission: "vault.read",
    });
    const pending = h.host.invokeGuestCommand("note.info", { path: "a.adoc" });
    expect(h.outgoing[1]).toMatchObject({
      direction: "request",
      method: "command.invoke",
      params: { id: "note.info", params: { path: "a.adoc" } },
    });
    await guestResponse(h, {
      type: SANDBOX_MESSAGE_TYPE,
      channel: h.host.channel,
      id: "h:1",
      direction: "response",
      ok: true,
      result: { ok: true },
    });
    await expect(pending).resolves.toEqual({ ok: true });
    h.host.dispose();
  });

  it("refuses protocol-invalid registrations and non-cloneable invoke params", async () => {
    const h = makeHost(["vault.read"]);
    await guestRequest(h, "g:1", "commands.register", {
      id: "bad",
      name: "Bad",
      requiredPermission: "unknown.capability",
    });
    expect(h.outgoing[0]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.registerCommand).not.toHaveBeenCalled();

    await guestRequest(h, "g:2", "commands.register", { id: "good", name: "Good" });
    await guestRequest(h, "g:3", "commands.register", { id: "good", name: "Duplicate" });
    expect(h.outgoing[2]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.services.registerCommand).toHaveBeenCalledTimes(1);

    await expect(h.host.invokeGuestCommand("good", { fn: () => "host" })).rejects.toThrow(TypeError);
    await guestRequest(h, "g:4", "command.invoke", { id: "good" });
    expect(h.outgoing[3]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    expect(h.outgoing.filter((m) => m.method === "command.invoke")).toHaveLength(0);
    h.host.dispose();
  });

  it("rejects non-cloneable inbound params without touching backend services", async () => {
    const h = makeHost();
    await guestRequest(h, "g:1", "commands.register", {
      id: "bad",
      name: () => "not cloneable",
    });
    await guestRequest(h, "g:2", "statusBar.setText", {
      id: "bad",
      text: "x",
      el: document.createElement("div"),
    });
    expect(h.rejected).toEqual(["payload", "payload"]);
    expect(h.outgoing.map((m) => m.error?.name)).toEqual(["TypeError", "TypeError"]);
    expect(h.services.registerCommand).not.toHaveBeenCalled();
    expect(h.services.setStatusBarItem).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("sets status bar text and removes tracked items on dispose", async () => {
    const h = makeHost();
    await guestRequest(h, "g:1", "statusBar.setText", { id: "counter", text: "3 notes" });
    expect(h.services.setStatusBarItem).toHaveBeenCalledWith(`${prefix}counter`, "3 notes");
    await guestRequest(h, "g:2", "statusBar.setText", { id: "counter", text: "4 notes" });
    expect(h.services.setStatusBarItem).toHaveBeenLastCalledWith(`${prefix}counter`, "4 notes");
    await guestRequest(h, "g:3", "statusBar.remove", { id: "counter" });
    expect(h.services.removeStatusBarItem).toHaveBeenCalledWith(`${prefix}counter`);
    h.host.dispose();
    expect(h.services.removeStatusBarItem).toHaveBeenCalledTimes(1);

    const h2 = makeHost();
    await guestRequest(h2, "g:1", "statusBar.setText", { id: "counter", text: "3 notes" });
    h2.host.dispose();
    expect(h2.services.removeStatusBarItem).toHaveBeenCalledWith(`${prefix}counter`);
  });

  it("rejects out-of-vault and absolute paths before any vault service call", async () => {
    const h = makeHost(["vault.read", "vault.write"]);
    const badPaths = [
      "/etc/passwd",
      "../secret.adoc",
      "notes/../../secret.adoc",
      "C:\\secret.adoc",
      "\\secret.adoc",
      ".",
      "..",
      "notes/\u0000a.adoc",
    ];
    for (const [index, path] of badPaths.entries()) {
      await guestRequest(h, `g:${index + 1}`, "vault.read", { path });
      expect(h.outgoing[index]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });
    }
    const offset = badPaths.length;
    for (const [index, path] of badPaths.entries()) {
      await guestRequest(h, `g:${offset + index + 1}`, "vault.write", { path, content: "x" });
      expect(h.outgoing[offset + index]).toMatchObject({
        ok: false,
        error: { name: "SandboxProtocolError" },
      });
    }
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    expect(h.denied).toHaveLength(0);

    await guestRequest(h, `g:${offset * 2 + 1}`, "vault.read", { path: "notes/a.adoc" });
    expect(h.services.readVaultFile).toHaveBeenCalledWith("notes/a.adoc");
    h.host.dispose();
  });

  it("serves a read-only string list gated by vault.read", async () => {
    const h = makeHost(["vault.read"]);
    await guestRequest(h, "g:1", "vault.listFiles");
    expect(h.services.listVaultFiles).toHaveBeenCalledTimes(1);
    expect(h.outgoing[0]).toMatchObject({ ok: true, result: ["a.adoc", "notes/b.adoc"] });

    h.services.listVaultFiles.mockResolvedValueOnce([document.body] as unknown as string[]);
    await guestRequest(h, "g:2", "vault.listFiles");
    expect(h.outgoing[1]).toMatchObject({ ok: false, error: { name: "SandboxProtocolError" } });

    const noPerm = makeHost([]);
    await guestRequest(noPerm, "g:1", "vault.listFiles");
    expect(noPerm.services.listVaultFiles).not.toHaveBeenCalled();
    expect(noPerm.denied.map((e) => e.permission)).toEqual(["vault.read"]);
    expect(noPerm.outgoing[0]).toMatchObject({ ok: false, error: { name: "CapabilityDeniedError" } });
    h.host.dispose();
    noPerm.host.dispose();
  });

  it("times out host-initiated command invokes and clears contributions on dispose", async () => {
    vi.useFakeTimers();
    try {
      const h = makeHost();
      const disposerSpy = vi.fn(() => undefined);
      h.services.registerCommand.mockReturnValueOnce(disposerSpy);
      await guestRequest(h, "g:1", "commands.register", { id: "slow", name: "Slow" });
      await guestRequest(h, "g:2", "statusBar.setText", { id: "s", text: "busy" });

      const timedOut = h.host.invokeGuestCommand("slow", {}, 25);
      const timeoutAssertion = expect(timedOut).rejects.toThrow(SandboxTimeoutError);
      await vi.advanceTimersByTimeAsync(25);
      await timeoutAssertion;

      const pending = h.host.invokeGuestCommand("slow", {});
      const disposeAssertion = expect(pending).rejects.toThrow(SandboxProtocolError);
      h.host.dispose();
      await disposeAssertion;
      expect(disposerSpy).toHaveBeenCalledTimes(1);
      expect(h.services.removeStatusBarItem).toHaveBeenCalledWith(`${prefix}s`);
      expect(h.outgoing.at(-1)).toMatchObject({ method: "guest.dispose", direction: "request" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("event subscription whitelist", () => {
  it("forwards only whitelisted read-only event payloads as cloned data", async () => {
    const h = makeHost();
    await guestRequest(h, "g:1", "events.subscribe", { event: "file:modified" });
    expect(h.outgoing[0]).toMatchObject({ ok: true, result: { id: "s:1", event: "file:modified" } });
    expect(h.services.subscribeEvent).toHaveBeenCalledTimes(1);
    const [event, handler] = h.services.subscribeEvent.mock.calls[0] as [string, (p: unknown) => void];
    expect(event).toBe("file:modified");
    expect(typeof handler).toBe("function");

    handler({ path: "notes/a.adoc" });
    expect(h.outgoing[1]).toMatchObject({
      direction: "event",
      method: "events.notify",
      params: { subscriptionId: "s:1", event: "file:modified", payload: { path: "notes/a.adoc" } },
    });
    expect(parseSandboxEnvelope(h.outgoing[1])).not.toBeNull();

    handler({ el: document.body });
    expect(h.rejected).toContain("event-payload");
    expect(h.outgoing).toHaveLength(2);

    await guestRequest(h, "g:2", "events.unsubscribe", { id: "s:1" });
    handler({ path: "notes/b.adoc" });
    expect(h.outgoing).toHaveLength(3);
    expect(h.outgoing[2]).toMatchObject({ ok: true, result: null });
    h.host.dispose();
  });

  it("rejects unknown and non-whitelisted event names", async () => {
    const h = makeHost(["vault.read"]);
    for (const [index, event] of ["commands.execute", "unknown:event", "__proto__", "constructor"].entries()) {
      await guestRequest(h, `g:${index + 1}`, "events.subscribe", { event });
    }
    expect(h.outgoing.map((m) => m.error?.name)).toEqual([
      "SandboxProtocolError",
      "SandboxProtocolError",
      "SandboxProtocolError",
      "SandboxProtocolError",
    ]);
    expect(h.services.subscribeEvent).not.toHaveBeenCalled();
    expect(isAllowedSandboxEvent("file:modified")).toBe(true);
    expect(isAllowedSandboxEvent("commands.execute")).toBe(false);
    expect(isAllowedSandboxEvent("toString")).toBe(false);
    expect(SANDBOX_EVENT_WHITELIST).toContain("vault:changed");
    h.host.dispose();
  });

  it("clears event subscriptions on dispose", async () => {
    const h = makeHost();
    let disposed = false;
    h.services.subscribeEvent.mockImplementationOnce(() => () => { disposed = true; });
    await guestRequest(h, "g:1", "events.subscribe", { event: "vault:changed" });
    h.host.dispose();
    expect(disposed).toBe(true);
  });
});

describe("guest bootstrap command and event handlers", () => {
  it("executes registered guest command handlers with cloned data and request ids", async () => {
    const guest = startGuest("c1", 30);
    const handler = vi.fn((params: unknown) => ({ echo: params, done: true }));
    const registration = guest.geode.registerCommand("note.info", handler, {
      name: "Note info",
      requiredPermission: "vault.read",
    });
    expect(guest.posted[0]).toMatchObject({
      direction: "request",
      method: "commands.register",
      params: { id: "note.info", name: "Note info", requiredPermission: "vault.read" },
    });
    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c1", id: "g:1",
      direction: "response", ok: true, result: { id: "note.info" },
    });
    await expect(registration).resolves.toHaveProperty("unregister");

    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c1", id: "h:9",
      direction: "request", method: "command.invoke",
      params: { id: "note.info", params: { path: "a.adoc" } },
    });
    await vi.waitFor(() => expect(guest.posted.length).toBe(2));
    expect(handler).toHaveBeenCalledWith({ path: "a.adoc" });
    expect(guest.posted[1]).toMatchObject({
      id: "h:9", direction: "response", ok: true,
      result: { echo: { path: "a.adoc" }, done: true },
    });
    expect(Object.values(guest.posted[1].result as Record<string, unknown>)
      .every((v) => typeof v !== "function")).toBe(true);
  });

  it("refuses non-cloneable handler results and unknown command ids", async () => {
    const guest = startGuest("c2", 30);
    const registration = guest.geode.registerCommand("bad.result", () => ({ fn: () => "secret" }));
    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c2", id: "g:1",
      direction: "response", ok: true, result: { id: "bad.result" },
    });
    await registration;

    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c2", id: "h:1",
      direction: "request", method: "command.invoke", params: { id: "bad.result" },
    });
    await vi.waitFor(() => expect(guest.posted.length).toBe(2));
    expect(guest.posted[1]).toMatchObject({
      id: "h:1", ok: false, error: { name: "TypeError" },
    });
    expect(guest.posted[1]).not.toHaveProperty("result");
    expect(JSON.stringify(guest.posted[1])).not.toContain("secret");

    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c2", id: "h:2",
      direction: "request", method: "command.invoke", params: { id: "toString" },
    });
    await vi.waitFor(() => expect(guest.posted.length).toBe(3));
    expect(guest.posted[2]).toMatchObject({
      id: "h:2", ok: false, error: { name: "SandboxProtocolError" },
    });
  });

  it("times out hanging handlers and clears them on guest.dispose", async () => {
    vi.useFakeTimers();
    try {
      const guest = startGuest("c3", 20);
      const handler = vi.fn(() => new Promise<unknown>(() => {}));
      const registration = guest.geode.registerCommand("hang", handler);
      guest.deliver({
        type: SANDBOX_MESSAGE_TYPE, channel: "c3", id: "g:1",
        direction: "response", ok: true, result: { id: "hang" },
      });
      await registration;
      guest.deliver({
        type: SANDBOX_MESSAGE_TYPE, channel: "c3", id: "h:1",
        direction: "request", method: "command.invoke", params: { id: "hang" },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(guest.posted.at(-1)).toMatchObject({
        id: "h:1", ok: false, error: { name: "SandboxTimeoutError" },
      });

      guest.deliver({
        type: SANDBOX_MESSAGE_TYPE, channel: "c3", id: "dispose",
        direction: "request", method: "guest.dispose",
      });
      guest.deliver({
        type: SANDBOX_MESSAGE_TYPE, channel: "c3", id: "h:2",
        direction: "request", method: "command.invoke", params: { id: "hang" },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(guest.posted.at(-1)).toMatchObject({
        id: "h:2", ok: false, error: { name: "SandboxProtocolError" },
      });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers whitelisted event payloads to local guest listeners", async () => {
    const guest = startGuest("c4", 30);
    const listener = vi.fn();
    const subscription = guest.geode.onEvent("file:modified", listener);
    expect(guest.posted[0]).toMatchObject({
      method: "events.subscribe", params: { event: "file:modified" },
    });
    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c4", id: "g:1",
      direction: "response", ok: true, result: { id: "s:1", event: "file:modified" },
    });
    await expect(subscription).resolves.toBe("s:1");

    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c4", id: "e:1",
      direction: "event", method: "events.notify",
      params: { subscriptionId: "s:1", event: "file:modified", payload: { path: "notes/a.adoc" } },
    });
    expect(listener).toHaveBeenCalledWith({ path: "notes/a.adoc" });

    const off = guest.geode.offEvent("s:1");
    expect(guest.posted[1]).toMatchObject({ method: "events.unsubscribe", params: { id: "s:1" } });
    guest.deliver({
      type: SANDBOX_MESSAGE_TYPE, channel: "c4", id: "g:2",
      direction: "response", ok: true, result: null,
    });
    await off;
  });
});
