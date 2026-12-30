/**
 * Isolated iframe plugin host (issue #236, phase 1).
 *
 * The host runs an external plugin inside a sandboxed iframe whose document
 * has its own strict CSP and an opaque origin. Nothing in the main thread is
 * handed to the frame by reference: every crossing is a structured-cloned
 * `postMessage` envelope with a per-instance channel token, a request id, and
 * an explicit capability check aligned with ADR-0008.
 *
 * The main thread exposes only four narrow service functions chosen by the
 * caller. It never exposes `window`, the raw `Vault`, `vault.adapter`,
 * `fetch`, `XMLHttpRequest`, the clipboard object, or the privileged `geode`
 * handle used by the in-process plugin path.
 */
import { createCapabilityGate, CapabilityDeniedError } from "./pluginCapabilities";
import type { PluginPermission } from "./pluginPermissions";
import type { HttpRequestParams, HttpResponseData } from "./net";

/** The request type constant shared by host and guest bootstrap. */
export const SANDBOX_MESSAGE_TYPE = "adkm-plugin-sandbox";

/** Methods the guest bootstrap may call on the host. */
export type SandboxMethod =
  | "ready"
  | "vault.read"
  | "vault.write"
  | "requestUrl"
  | "clipboard.writeText";

/** Capability required for each method (`ready` needs none). */
export const SANDBOX_METHOD_CAPABILITIES: Readonly<
  Record<SandboxMethod, PluginPermission | null>
> = {
  ready: null,
  "vault.read": "vault.read",
  "vault.write": "vault.write",
  requestUrl: "network",
  "clipboard.writeText": "clipboard",
};

/** Narrow, capability-scoped services the main thread opts into handing over. */
export interface SandboxCoreServices {
  readVaultFile(path: string): Promise<string>;
  writeVaultFile(path: string, content: string): Promise<void>;
  requestUrl(params: HttpRequestParams): Promise<HttpResponseData>;
  clipboardWriteText(text: string): Promise<void>;
}

export interface SandboxHostOptions {
  /** Plugin identity used in denial diagnostics. */
  pluginId: string;
  /** Declared manifest permissions; normalized by `parsePluginPermissions`. */
  declaredPermissions: readonly PluginPermission[] | undefined;
  /** Only these narrow functions cross the boundary. */
  services: SandboxCoreServices;
  /** Optional plugin source embedded as an inline script in the frame document. */
  pluginSource?: string;
  /** Request/response correlation timeout in milliseconds (default 3000). */
  timeoutMs?: number;
  /** Expected `MessageEvent.origin` of the frame (default `"null"` for opaque origin). */
  expectedOrigin?: string;
  /** Per-instance channel token; generated when omitted. */
  channel?: string;
  /** Parent element that hosts the iframe (default `document.body`). */
  mount?: HTMLElement;
  /** Message window used to listen for replies (default global `window`). */
  messageWindow?: Window;
  /** Observability hook for capability denials. */
  onDenied?: (err: CapabilityDeniedError) => void;
  /** Observability hook for rejected untrusted messages. */
  onRejected?: (reason: string) => void;
}

export interface SandboxEnvelope {
  type: typeof SANDBOX_MESSAGE_TYPE;
  channel: string;
  id: string;
  direction: "request" | "response";
  method?: SandboxMethod | string;
  params?: unknown;
  ok?: boolean;
  result?: unknown;
  error?: { name: string; message: string };
}

/** Rejected when a correlated request never receives a response in time. */
export class SandboxTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`sandbox request "${method}" timed out after ${timeoutMs}ms`);
    this.name = "SandboxTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** Rejected when the bridge is closed or receives a malformed payload. */
export class SandboxProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxProtocolError";
  }
}

/**
 * Accept only an exact expected origin. `"null"` is the origin reported by a
 * `sandbox="allow-scripts"` frame without `allow-same-origin`; wildcard is
 * never accepted, and a non-opaque expected origin must be an absolute
 * http(s) origin (scheme + host + optional port, no path/query/fragment).
 */
export function isAllowedSandboxOrigin(actual: string, expected: string): boolean {
  if (expected === "*" || expected.trim() === "") return false;
  if (expected === "null") return actual === "null";
  let url: URL;
  try {
    url = new URL(expected);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return false;
  return actual === url.origin;
}

/**
 * Assert that a value can cross the `postMessage` boundary by structured
 * clone. Functions, symbols, DOM nodes and host object references throw
 * instead of being silently dropped or (worse) leaking a live reference.
 */
export function assertStructuredCloneable(value: unknown): void {
  const seen = new WeakSet<object>();
  const visit = (v: unknown, depth: number): void => {
    if (depth > 32) throw new TypeError("payload nesting exceeds 32 levels");
    if (v === null || v === undefined) return;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return;
    if (t === "function" || t === "symbol") {
      throw new TypeError(`payload contains non-cloneable ${t}`);
    }
    if (t !== "object") throw new TypeError("payload contains an unsupported value");
    const obj = v as object;
    if (seen.has(obj)) return;
    seen.add(obj);
    // Reject DOM nodes explicitly: some non-browser structuredClone shims
    // clone foreign-realm node objects as plain data instead of throwing.
    if (typeof (obj as { nodeType?: unknown }).nodeType === "number") {
      throw new TypeError("payload contains a DOM node");
    }
    const proto = Object.getPrototypeOf(obj);
    const plainOrBuiltin = proto === Object.prototype || proto === null ||
      proto === Array.prototype || proto === Date.prototype || proto === RegExp.prototype ||
      proto === Map.prototype || proto === Set.prototype || proto === Error.prototype ||
      obj instanceof ArrayBuffer || ArrayBuffer.isView(obj) || obj instanceof Error ||
      (typeof Blob !== "undefined" && obj instanceof Blob) ||
      (typeof URL !== "undefined" && obj instanceof URL);
    if (!plainOrBuiltin) throw new TypeError("payload contains a non-plain host object");
    if (obj instanceof Map) {
      for (const [k, entry] of obj) {
        visit(k, depth + 1);
        visit(entry, depth + 1);
      }
      return;
    }
    if (obj instanceof Set) {
      for (const entry of obj) visit(entry, depth + 1);
      return;
    }
    for (const key of Object.keys(obj)) {
      visit((obj as Record<string, unknown>)[key], depth + 1);
    }
  };
  visit(value, 0);
  if (typeof globalThis.structuredClone === "function") {
    globalThis.structuredClone(value);
  }
}

/** Return a plain object when `value` is a valid envelope, otherwise null. */
export function parseSandboxEnvelope(value: unknown): SandboxEnvelope | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    assertStructuredCloneable(value);
  } catch {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (obj["type"] !== SANDBOX_MESSAGE_TYPE) return null;
  if (typeof obj["channel"] !== "string" || typeof obj["id"] !== "string") return null;
  if (obj["direction"] !== "request" && obj["direction"] !== "response") return null;
  return obj as unknown as SandboxEnvelope;
}

/** Own-method check only: `in` would also accept Object.prototype keys. */
function isSandboxMethod(method: string): method is SandboxMethod {
  return Object.hasOwn(SANDBOX_METHOD_CAPABILITIES, method);
}

/** Escape a script body so it cannot terminate its own `<script>` element. */
function escapeInlineScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script");
}

/** Generate a fresh channel token without relying on a specific crypto API. */
function generateChannel(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Build the iframe document. The inline CSP disallows all network, nested
 * frames, objects, form submission and dynamic code evaluation; the frame is
 * additionally isolated by `sandbox="allow-scripts"` (no `allow-same-origin`).
 *
 * The guest receives only `globalThis.geode.call(method, params)` — a frozen
 * facade returning a Promise of structured-clone data, with its own timeout
 * and request-id correlation. The channel token identifies this frame
 * instance against unrelated frames; the security boundary is the capability
 * gate on the host, not secrecy of the token from code already inside the frame.
 */
export function buildSandboxDocument(options: {
  channel: string;
  timeoutMs: number;
  pluginSource?: string;
}): string {
  const channel = JSON.stringify(options.channel);
  const timeoutMs = JSON.stringify(options.timeoutMs);
  const bootstrap = `(function () {
  "use strict";
  var CHANNEL = ${channel};
  var TIMEOUT = ${timeoutMs};
  var TYPE = ${JSON.stringify(SANDBOX_MESSAGE_TYPE)};
  var seq = 0;
  var pending = Object.create(null);
  // Best-effort reduction of ambient globals; the frame CSP is the primary guard.
  ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker"]
    .forEach(function (name) { try { delete globalThis[name]; } catch (_) {} });
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== TYPE) return;
    if (data.channel !== CHANNEL || data.direction !== "response") return;
    var entry = pending[data.id];
    if (!entry) return;
    delete pending[data.id];
    clearTimeout(entry.timer);
    if (data.ok) entry.resolve(data.result);
    else {
      var err = new Error((data.error && data.error.message) || "sandbox request failed");
      err.name = (data.error && data.error.name) || "Error";
      entry.reject(err);
    }
  });
  function call(method, params) {
    if (typeof method !== "string") return Promise.reject(new TypeError("method must be a string"));
    var id = "g:" + (++seq);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        delete pending[id];
        var err = new Error('sandbox request "' + method + '" timed out after ' + TIMEOUT + 'ms');
        err.name = "SandboxTimeoutError";
        reject(err);
      }, TIMEOUT);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      try {
        window.parent.postMessage({
          type: TYPE, channel: CHANNEL, id: id,
          direction: "request", method: method, params: params
        }, "*");
      } catch (err) {
        delete pending[id];
        clearTimeout(timer);
        reject(err);
      }
    });
  }
  Object.defineProperty(globalThis, "geode", {
    value: Object.freeze({ call: call }),
    writable: false,
    configurable: false
  });
})();`;
  const pluginScript = options.pluginSource === undefined
    ? ""
    : `\n<script>${escapeInlineScript(options.pluginSource)}</script>`;
  return `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">` +
    `</head><body><script>${bootstrap}</script>${pluginScript}</body></html>`;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Main-thread host for one sandboxed iframe instance.
 *
 * Callers must supply narrow service functions only. `start()` attaches the
 * iframe and installs the message listener; `dispose()` tears both down and
 * rejects any pending host-initiated calls.
 */
export class SandboxHost {
  readonly iframe: HTMLIFrameElement;
  readonly channel: string;
  readonly effective: ReadonlySet<PluginPermission>;

  private readonly expectedOrigin: string;
  private readonly timeoutMs: number;
  private readonly services: SandboxCoreServices;
  private readonly messageWindow: Window;
  private readonly onDenied?: (err: CapabilityDeniedError) => void;
  private readonly onRejected?: (reason: string) => void;
  private readonly gate: ReturnType<typeof createCapabilityGate>;
  private readonly pending = new Map<string, PendingCall>();
  private seq = 0;
  private started = false;
  private disposed = false;
  private readonly listener: (event: MessageEvent) => void;

  constructor(private readonly options: SandboxHostOptions) {
    this.channel = options.channel ?? generateChannel();
    this.expectedOrigin = options.expectedOrigin ?? "null";
    if (!isAllowedSandboxOrigin(this.expectedOrigin, this.expectedOrigin)) {
      throw new SandboxProtocolError("invalid expected sandbox origin");
    }
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.services = options.services;
    this.messageWindow = options.messageWindow ?? globalThis.window;
    this.onDenied = options.onDenied;
    this.onRejected = options.onRejected;
    this.gate = createCapabilityGate(
      { id: options.pluginId, source: "external", permissions: options.declaredPermissions ?? [] },
      (err) => this.onDenied?.(err),
    );
    this.effective = this.gate.effective;

    const iframe = globalThis.document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", `sandbox:${options.pluginId}`);
    iframe.setAttribute(
      "srcdoc",
      buildSandboxDocument({
        channel: this.channel,
        timeoutMs: this.timeoutMs,
        pluginSource: options.pluginSource,
      }),
    );
    this.iframe = iframe;
    this.listener = (event: MessageEvent) => {
      void this.handleMessage(event);
    };
  }

  /** Attach the iframe and begin accepting messages from it. */
  start(): void {
    if (this.started || this.disposed) {
      throw new SandboxProtocolError("sandbox already started or disposed");
    }
    this.started = true;
    const mount = this.options.mount ?? globalThis.document.body;
    mount.appendChild(this.iframe);
    this.messageWindow.addEventListener("message", this.listener);
  }

  /** Detach the iframe, drop the listener and reject pending host calls. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.messageWindow.removeEventListener("message", this.listener);
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new SandboxProtocolError("sandbox disposed"));
      this.pending.delete(id);
    }
    this.iframe.remove();
  }

  /** Host-initiated request with correlation id and timeout. */
  callGuest(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (this.disposed) return Promise.reject(new SandboxProtocolError("sandbox disposed"));
    assertStructuredCloneable(params);
    const id = `h:${++this.seq}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SandboxTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.postToGuest({
        type: SANDBOX_MESSAGE_TYPE,
        channel: this.channel,
        id,
        direction: "request",
        method,
        params,
      });
    });
  }

  /**
   * Validate and dispatch one incoming `message` event. Untrusted events are
   * dropped with an observable reason and never reach a capability handler.
   */
  async handleMessage(event: MessageEvent): Promise<void> {
    if (!this.started || this.disposed) {
      this.onRejected?.("not-started");
      return;
    }
    const source = this.iframe.contentWindow;
    if (!source || event.source !== source) {
      this.onRejected?.("source");
      return;
    }
    if (!isAllowedSandboxOrigin(event.origin, this.expectedOrigin)) {
      this.onRejected?.("origin");
      return;
    }
    const envelope = parseSandboxEnvelope(event.data);
    if (!envelope || envelope.channel !== this.channel) {
      this.onRejected?.("channel");
      return;
    }
    if (envelope.direction === "response") {
      this.resolvePending(envelope);
      return;
    }
    await this.handleRequest(envelope);
  }

  private resolvePending(envelope: SandboxEnvelope): void {
    const entry = this.pending.get(envelope.id);
    if (!entry) return;
    this.pending.delete(envelope.id);
    clearTimeout(entry.timer);
    if (envelope.ok === true) entry.resolve(envelope.result);
    else {
      const err = new Error(envelope.error?.message ?? "sandbox request failed");
      err.name = envelope.error?.name ?? "Error";
      entry.reject(err);
    }
  }

  private async handleRequest(envelope: SandboxEnvelope): Promise<void> {
    const id = envelope.id;
    try {
      if (typeof envelope.method !== "string" || !isSandboxMethod(envelope.method)) {
        throw new SandboxProtocolError(`unknown sandbox method "${String(envelope.method)}"`);
      }
      const method = envelope.method;
      const capability = SANDBOX_METHOD_CAPABILITIES[method];
      if (capability !== null) this.gate.check(capability);
      const result = await this.invoke(method, envelope.params);
      assertStructuredCloneable(result);
      this.postToGuest({
        type: SANDBOX_MESSAGE_TYPE,
        channel: this.channel,
        id,
        direction: "response",
        ok: true,
        result,
      });
    } catch (err) {
      const error = err instanceof Error
        ? { name: err.name, message: err.message }
        : { name: "Error", message: String(err) };
      this.postToGuest({
        type: SANDBOX_MESSAGE_TYPE,
        channel: this.channel,
        id,
        direction: "response",
        ok: false,
        error,
      });
    }
  }

  private async invoke(method: SandboxMethod, params: unknown): Promise<unknown> {
    if (method === "ready") {
      return { effective: [...this.effective] };
    }
    const obj = params !== null && typeof params === "object" && !Array.isArray(params)
      ? params as Record<string, unknown>
      : null;
    if (method === "vault.read") {
      const path = obj?.["path"];
      if (typeof path !== "string" || path === "") {
        throw new SandboxProtocolError("vault.read requires a non-empty string path");
      }
      return this.services.readVaultFile(path);
    }
    if (method === "vault.write") {
      const path = obj?.["path"];
      const content = obj?.["content"];
      if (typeof path !== "string" || path === "" || typeof content !== "string") {
        throw new SandboxProtocolError("vault.write requires string path and content");
      }
      await this.services.writeVaultFile(path, content);
      return null;
    }
    if (method === "requestUrl") {
      const url = obj?.["url"];
      if (typeof url !== "string" || !/^https?:/i.test(url)) {
        throw new SandboxProtocolError("requestUrl requires an http/https url");
      }
      assertStructuredCloneable(params);
      return this.services.requestUrl(params as HttpRequestParams);
    }
    if (method === "clipboard.writeText") {
      const text = obj?.["text"];
      if (typeof text !== "string") {
        throw new SandboxProtocolError("clipboard.writeText requires a string text");
      }
      await this.services.clipboardWriteText(text);
      return null;
    }
    throw new SandboxProtocolError(`unsupported sandbox method "${method}"`);
  }

  private postToGuest(envelope: SandboxEnvelope): void {
    assertStructuredCloneable(envelope);
    // An opaque-origin frame cannot be targeted by a specific origin; incoming
    // messages are still strictly checked for source, origin and channel.
    const targetOrigin = this.expectedOrigin === "null" ? "*" : this.expectedOrigin;
    this.iframe.contentWindow?.postMessage(envelope, targetOrigin);
  }
}
