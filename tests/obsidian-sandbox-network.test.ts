// @vitest-environment jsdom
/**
 * Network and clipboard iframe bridge behavior and acceptance checks.
 *
 * Verifies narrow host services, guest capability gating, pre-RPC payload
 * validation, a stable plain-data error contract, disposal without hanging
 * requests, and complete method-to-capability mapping.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import {
  SANDBOX_MESSAGE_TYPE,
  SANDBOX_METHOD_CAPABILITIES,
  type SandboxEnvelope,
} from "@core/pluginSandbox";
import type { PluginPermission } from "@core/pluginPermissions";
import type { HttpRequestParams, HttpResponseData } from "@core/net";
import {
  createSandboxNetworkServices,
  hasCompleteSandboxNetworkCapabilityMapping,
  installSandboxNetworkApi,
  normalizeSandboxNetworkError,
  SANDBOX_NETWORK_CAPABILITIES,
  SANDBOX_NETWORK_ERROR_CODES,
  SandboxNetworkError,
  toSandboxNetworkErrorData,
  type SandboxNetworkApi,
  type SandboxNetworkApp,
  type SandboxNetworkGeode,
  type SandboxNetworkServices,
} from "@compat/obsidian/sandboxNetworkBridge";
import { SandboxHost } from "@core/pluginSandbox";

interface BridgeHarness {
  host: SandboxHost;
  api: SandboxNetworkApi;
  services: SandboxNetworkServices;
  denied: CapabilityDeniedError[];
  guestRequests: Array<{ method?: string; params?: unknown }>;
  rawCall(method: string, params?: unknown): Promise<unknown>;
  hostResponses: SandboxEnvelope[];
  app: SandboxNetworkApp & {
    requestUrl: ReturnType<typeof vi.fn>;
    clipboard: { writeText: ReturnType<typeof vi.fn> };
  };
  dispose(): void;
}

function makeBridge(
  permissions: readonly PluginPermission[],
  options: { serviceTimeoutMs?: number } = {},
): BridgeHarness {
  const denied: CapabilityDeniedError[] = [];
  const guestRequests: Array<{ method?: string; params?: unknown }> = [];
  const hostResponses: SandboxEnvelope[] = [];
  const app = {
    requestUrl: vi.fn(async (params: HttpRequestParams): Promise<HttpResponseData> => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      bodyBase64: btoa(params.url),
    })),
    clipboard: { writeText: vi.fn(async () => {}) },
  };
  const services = createSandboxNetworkServices(app, { timeoutMs: options.serviceTimeoutMs });
  const host = new SandboxHost({
    pluginId: "net.bridge.test",
    declaredPermissions: permissions,
    services: {
      ...services,
      readVaultFile: async () => "",
      writeVaultFile: async () => {},
    },
    channel: "bridge-test",
    timeoutMs: 200,
    onDenied: (err) => denied.push(err),
  });
  host.start();
  const child = host.iframe.contentWindow;
  if (!child) throw new Error("missing child window");

  const guestListeners = new Set<(event: MessageEvent) => void>();
  vi.spyOn(child, "postMessage").mockImplementation(((data: unknown) => {
    const envelope = data as SandboxEnvelope;
    hostResponses.push(envelope);
    for (const listener of guestListeners) {
      listener(new MessageEvent("message", { origin: "null", source: window, data: envelope }));
    }
  }) as typeof child.postMessage);

  const guestPending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
  }>();
  guestListeners.add((event: MessageEvent) => {
    const envelope = event.data as SandboxEnvelope;
    if (envelope.direction !== "response") return;
    const entry = guestPending.get(envelope.id);
    if (!entry) return;
    guestPending.delete(envelope.id);
    if (envelope.ok === true) entry.resolve(envelope.result);
    else {
      const err = new Error(envelope.error?.message ?? "sandbox request failed");
      err.name = envelope.error?.name ?? "Error";
      entry.reject(err);
    }
  });

  let seq = 0;
  const rawCall = (method: string, params?: unknown): Promise<unknown> => {
    const id = `g:${++seq}`;
    guestRequests.push({ method, params });
    return new Promise<unknown>((resolve, reject) => {
      guestPending.set(id, { resolve, reject });
      const envelope: SandboxEnvelope = {
        type: SANDBOX_MESSAGE_TYPE,
        channel: host.channel,
        id,
        direction: "request",
        method,
        params,
      };
      void host.handleMessage(
        new MessageEvent("message", { origin: "null", source: child, data: envelope }),
      );
    });
  };
  const geode: SandboxNetworkGeode = { call: rawCall };

  const api = installSandboxNetworkApi(geode);
  return {
    host,
    api,
    services,
    denied,
    guestRequests,
    rawCall,
    hostResponses,
    app,
    dispose: () => {
      api.dispose();
      services.dispose();
      host.dispose();
      document.body.innerHTML = "";
    },
  };
}

async function expectBridgeError(
  action: () => Promise<unknown>,
  code: SandboxNetworkErrorCode,
): Promise<SandboxNetworkError> {
  try {
    await action();
  } catch (err) {
    expect(err).toBeInstanceOf(SandboxNetworkError);
    const bridgeErr = err as SandboxNetworkError;
    expect(bridgeErr.code).toBe(code);
    expect(bridgeErr.name).toBe(code);
    expect(bridgeErr.message).not.toContain("    at ");
    return bridgeErr;
  }
  throw new Error(`expected rejection with code ${code}`);
}

type SandboxNetworkErrorCode = (typeof SANDBOX_NETWORK_ERROR_CODES)[keyof typeof SANDBOX_NETWORK_ERROR_CODES];

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("declared capabilities", () => {
  it("completes a request round-trip and a clipboard write with plain clone data", async () => {
    const h = makeBridge(["network", "clipboard"]);
    try {
      const params: HttpRequestParams = {
        url: "https://example.com/feed",
        method: "POST",
        headers: { "X-Test": "1" },
        contentType: "text/plain",
        bodyText: "ping",
      };
      const response = await h.api.requestUrl(params);
      expect(response).toEqual({
        status: 200,
        headers: { "content-type": "text/plain" },
        bodyBase64: btoa("https://example.com/feed"),
      });
      expect(Object.getPrototypeOf(response)).toBe(Object.prototype);
      expect(h.app.requestUrl).toHaveBeenCalledTimes(1);
      expect(h.app.requestUrl).toHaveBeenCalledWith(params);
      expect(h.guestRequests[0]).toEqual({ method: "ready", params: undefined });

      await h.api.clipboard.writeText("copied text");
      expect(h.app.clipboard.writeText).toHaveBeenCalledWith("copied text");
      expect(h.hostResponses.every((r) => r.ok === true)).toBe(true);
      expect(h.denied).toEqual([]);
    } finally {
      h.dispose();
    }
  });

  it("exposes only narrow functions as the enumerable bridge surface", () => {
    const h = makeBridge(["network", "clipboard"]);
    try {
      expect(Object.keys(h.services)).toEqual(["requestUrl", "clipboardWriteText"]);
      expect(Object.keys(h.api)).toEqual(["requestUrl", "clipboard"]);
      expect(Object.keys(h.api.clipboard)).toEqual(["writeText"]);
      expect(Object.isFrozen(h.api)).toBe(true);
      expect(Object.isFrozen(h.api.clipboard)).toBe(true);
      expect(Object.isFrozen(h.services)).toBe(true);
      for (const value of Object.values(h.services)) expect(typeof value).toBe("function");
      expect(typeof h.api.requestUrl).toBe("function");
      expect(typeof h.api.clipboard.writeText).toBe("function");
      expect("fetch" in h.api).toBe(false);
      expect("XMLHttpRequest" in h.api).toBe(false);
      expect("navigator" in h.api).toBe(false);
    } finally {
      h.dispose();
    }
  });

  it("maps both bridge methods to their declared capabilities", () => {
    expect(hasCompleteSandboxNetworkCapabilityMapping()).toBe(true);
    expect(SANDBOX_NETWORK_CAPABILITIES).toEqual({
      requestUrl: "network",
      "clipboard.writeText": "clipboard",
    });
    expect(SANDBOX_METHOD_CAPABILITIES["requestUrl"]).toBe("network");
    expect(SANDBOX_METHOD_CAPABILITIES["clipboard.writeText"]).toBe("clipboard");
  });
});

describe("capability denial without backend side effects", () => {
  it("rejects network when undeclared and never invokes the transport", async () => {
    const h = makeBridge(["clipboard"]);
    try {
      await expectBridgeError(
        () => h.api.requestUrl("https://example.com/a"),
        SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED,
      );
      expect(h.guestRequests.map((r) => r.method)).toEqual(["ready"]);
      expect(h.app.requestUrl).not.toHaveBeenCalled();
      expect(h.denied.map((e) => e.permission)).toEqual([]);
    } finally {
      h.dispose();
    }
  });

  it("rejects clipboard when undeclared and never invokes native clipboard", async () => {
    const h = makeBridge(["network"]);
    try {
      await expectBridgeError(
        () => h.api.clipboard.writeText("secret"),
        SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED,
      );
      expect(h.guestRequests.map((r) => r.method)).toEqual(["ready"]);
      expect(h.app.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      h.dispose();
    }
  });

  it("lets the host gate reject a guest that bypasses the facade capability check", async () => {
    const h = makeBridge([]);
    try {
      let err: Error | undefined;
      try {
        await h.rawCall("requestUrl", { url: "https://example.com/bypass" });
      } catch (caught) {
        err = caught as Error;
      }
      expect(err?.name).toBe("CapabilityDeniedError");
      expect(err?.message.toLowerCase()).toContain("network");
      expect(normalizeSandboxNetworkError(err).name).toBe(
        SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED,
      );
      expect(h.app.requestUrl).not.toHaveBeenCalled();
      expect(h.denied.map((e) => e.permission)).toEqual(["network"]);
    } finally {
      h.dispose();
    }
  });
});

describe("guest-side validation", () => {
  it("rejects non-http/https and malformed URLs before any RPC", async () => {
    const h = makeBridge(["network", "clipboard"]);
    try {
      const badUrls = [
        "file:///etc/passwd",
        "data:text/plain,hello",
        "javascript:alert(1)",
        "http:example.com",
        "ftp://example.com/x",
        "/relative/path",
        " https://example.com/",
        "https://example.com/\n",
      ];
      for (const url of badUrls) {
        await expectBridgeError(
          () => h.api.requestUrl(url),
          SANDBOX_NETWORK_ERROR_CODES.INVALID_URL,
        );
      }
      await expectBridgeError(
        () => h.api.requestUrl({ url: "https://example.com", unexpected: "field" } as unknown as HttpRequestParams),
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      );
      expect(h.guestRequests).toEqual([]);
      expect(h.app.requestUrl).not.toHaveBeenCalled();
    } finally {
      h.dispose();
    }
  });

  it("rejects non-cloneable payloads before any RPC", async () => {
    const h = makeBridge(["network", "clipboard"]);
    try {
      await expectBridgeError(
        () => h.api.requestUrl({ url: "https://example.com", headers: { cb: (() => 1) as unknown as string } }),
        SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      );
      await expectBridgeError(
        () => h.api.requestUrl({ url: "https://example.com", bodyText: document.body as unknown as string }),
        SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      );
      class HostObject { readonly value = 1; }
      await expectBridgeError(
        () => h.api.requestUrl({ url: "https://example.com", contentType: new HostObject() as unknown as string }),
        SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      );
      let deep: Record<string, unknown> = { url: "https://example.com" };
      for (let i = 0; i < 40; i++) deep = { child: deep };
      await expectBridgeError(
        () => h.api.requestUrl(deep as unknown as HttpRequestParams),
        SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      );
      await expectBridgeError(
        () => h.api.clipboard.writeText(1 as unknown as string),
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      );
      expect(h.guestRequests).toEqual([]);
      expect(h.app.requestUrl).not.toHaveBeenCalled();
      expect(h.app.clipboard.writeText).not.toHaveBeenCalled();
    } finally {
      h.dispose();
    }
  });

  it("enforces URL, cloneability and response shape on the host service directly", async () => {
    const app: SandboxNetworkApp = { requestUrl: vi.fn(async () => ({ status: 200, headers: {}, bodyBase64: "" })) };
    const services = createSandboxNetworkServices(app);
    try {
      await expectBridgeError(
        () => services.requestUrl({ url: "file:///etc/passwd" }),
        SANDBOX_NETWORK_ERROR_CODES.INVALID_URL,
      );
      await expectBridgeError(
        () => services.requestUrl({ url: "https://example.com", headers: { f: (() => 1) as unknown as string } }),
        SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      );
      await expectBridgeError(
        () => services.requestUrl({ url: "https://example.com", bodyText: "a", bodyBase64: "YQ==" }),
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      );
      await expectBridgeError(
        () => services.clipboardWriteText(7 as unknown as string),
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      );
      expect(app.requestUrl).not.toHaveBeenCalled();
    } finally {
      services.dispose();
    }
  });
});

describe("error code contract", () => {
  it("normalizes host exceptions to plain { name, message } / { code, message } without stack or Response", () => {
    const raw = new Error("boom\nsandbox: network failure\n    at hostFn (net.ts:10:5)");
    (raw as Error & { response?: unknown }).response = new Response("raw body", { status: 500 });
    const normalized = normalizeSandboxNetworkError(raw);
    expect(normalized).toEqual({ name: SANDBOX_NETWORK_ERROR_CODES.TRANSPORT, message: "boom" });
    expect(toSandboxNetworkErrorData(raw)).toEqual({
      code: SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      message: "boom",
    });
    expect(Object.keys(normalized)).toEqual(["name", "message"]);
    expect(Object.keys(toSandboxNetworkErrorData(raw))).toEqual(["code", "message"]);
    expect(JSON.stringify(normalized)).not.toContain("at hostFn");
    expect(JSON.stringify(normalized)).not.toContain("raw body");

    expect(normalizeSandboxNetworkError(new CapabilityDeniedError("external", "network")))
      .toEqual({ name: SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED, message: expect.any(String) });
    expect(normalizeSandboxNetworkError("plain failure", SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED))
      .toEqual({ name: SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED, message: "plain failure" });
    expect(normalizeSandboxNetworkError(new TypeError("payload contains non-cloneable function")))
      .toEqual({ name: SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE, message: "payload contains non-cloneable function" });
    expect(normalizeSandboxNetworkError(new SandboxNetworkError(SANDBOX_NETWORK_ERROR_CODES.DISPOSED, "closed")))
      .toEqual({ name: SANDBOX_NETWORK_ERROR_CODES.DISPOSED, message: "closed" });
  });

  it("surfaces a stable code across the frame when the host transport throws with a stack", async () => {
    const failing = makeBridge(["network", "clipboard"]);
    try {
      failing.app.requestUrl.mockImplementationOnce(async () => {
        const err = new Error("upstream failure\n    at /private/host/net.ts:42:9");
        (err as Error & { response?: unknown }).response = new Response("secret", { status: 502 });
        throw err;
      });
      const err = await expectBridgeError(
        () => failing.api.requestUrl("https://example.com/error"),
        SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      );
      expect(err.message).toBe("upstream failure");
      const responses = failing.hostResponses.filter((r) => r.ok === false);
      expect(responses.length).toBeGreaterThan(0);
      for (const response of responses) {
        expect(Object.keys(response.error ?? {})).toEqual(["name", "message"]);
        expect(JSON.stringify(response)).not.toContain("/private/host");
        expect(JSON.stringify(response)).not.toContain("secret");
      }
    } finally {
      failing.dispose();
    }
  });

  it("rejects non-cloneable transport responses instead of forwarding live objects", async () => {
    const h = makeBridge(["network"]);
    try {
      h.app.requestUrl.mockImplementationOnce(async () => new Response("raw") as unknown as HttpResponseData);
      await expectBridgeError(
        () => h.api.requestUrl("https://example.com/raw"),
        SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      );
      expect(h.hostResponses.some((r) => r.ok === false)).toBe(true);
    } finally {
      h.dispose();
    }
  });

  it("returns a stable code when the clipboard is unavailable or fails", async () => {
    const h = makeBridge(["clipboard"]);
    try {
      h.app.clipboard.writeText.mockImplementationOnce(async () => {
        throw new Error("denied by OS\n    at /private/clipboard.rs:9");
      });
      const err = await expectBridgeError(
        () => h.api.clipboard.writeText("x"),
        SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED,
      );
      expect(err.message).toBe("denied by OS");

      const original = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
      Object.defineProperty(globalThis.navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
      try {
        const bare = createSandboxNetworkServices({});
        await expectBridgeError(
          () => bare.clipboardWriteText("x"),
          SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_UNAVAILABLE,
        );
        bare.dispose();
      } finally {
        if (original) Object.defineProperty(globalThis.navigator, "clipboard", original);
      }
    } finally {
      h.dispose();
    }
  });
});

describe("disposal and pending requests", () => {
  it("rejects in-flight host service operations on dispose and clears pending count", async () => {
    let release!: (value: HttpResponseData) => void;
    const app: SandboxNetworkApp = {
      requestUrl: () => new Promise<HttpResponseData>((resolve) => { release = resolve; }),
      clipboard: { writeText: vi.fn(async () => {}) },
    };
    const services = createSandboxNetworkServices(app);
    const inFlight = services.requestUrl({ url: "https://example.com/slow" });
    expect(services.pendingCount).toBe(1);
    services.dispose();
    await expectBridgeError(() => inFlight, SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect(services.pendingCount).toBe(0);
    await expectBridgeError(
      () => services.requestUrl({ url: "https://example.com/after" }),
      SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
    );
    await expectBridgeError(
      () => services.clipboardWriteText("after"),
      SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
    );
    release({ status: 200, headers: {}, bodyBase64: "" });
  });

  it("rejects in-flight guest facade operations on dispose with no later RPC", async () => {
    let calls = 0;
    const geode: SandboxNetworkGeode = {
      call: (method) => {
        calls++;
        if (method === "ready") return Promise.resolve({ effective: ["network", "clipboard"] });
        return new Promise<unknown>(() => undefined);
      },
    };
    const api = installSandboxNetworkApi(geode);
    const inFlight = api.requestUrl("https://example.com/slow");
    await Promise.resolve();
    await Promise.resolve();
    expect(api.pendingCount).toBe(1);
    api.dispose();
    await expectBridgeError(() => inFlight, SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect(api.pendingCount).toBe(0);
    await expectBridgeError(
      () => api.requestUrl("https://example.com/after"),
      SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
    );
    await expectBridgeError(
      () => api.clipboard.writeText("after"),
      SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
    );
    expect(calls).toBe(1);
  });

  it("times out stalled host operations and releases the pending slot", async () => {
    const app: SandboxNetworkApp = {
      requestUrl: () => new Promise<HttpResponseData>(() => undefined),
    };
    const services = createSandboxNetworkServices(app, { timeoutMs: 5 });
    try {
      await expectBridgeError(
        () => services.requestUrl({ url: "https://example.com/stalled" }),
        SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      );
      expect(services.pendingCount).toBe(0);
    } finally {
      services.dispose();
    }
  });
});
