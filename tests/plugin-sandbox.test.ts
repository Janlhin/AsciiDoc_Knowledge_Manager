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
  SANDBOX_MESSAGE_TYPE,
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
