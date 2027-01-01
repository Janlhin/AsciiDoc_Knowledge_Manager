/**
 * Isolated iframe plugin host (issue #236).
 *
 * The host runs an external plugin inside a sandboxed iframe whose document
 * has its own strict CSP and an opaque origin. Nothing in the main thread is
 * handed to the frame by reference: every crossing is a structured-cloned
 * `postMessage` envelope with a per-instance channel token, a request id, and
 * an explicit capability check aligned with ADR-0008.
 *
 * The main thread exposes only narrow service functions chosen by the caller.
 * It never exposes `window`, the raw `Vault`, `vault.adapter`,
 * `fetch`, `XMLHttpRequest`, the clipboard object, or the privileged `geode`
 * handle used by the in-process plugin path.
 */
import { createCapabilityGate, CapabilityDeniedError } from "./pluginCapabilities";
import { PLUGIN_PERMISSIONS, type PluginPermission } from "./pluginPermissions";
import type { HttpRequestParams, HttpResponseData } from "./net";

/** The request type constant shared by host and guest bootstrap. */
export const SANDBOX_MESSAGE_TYPE = "adkm-plugin-sandbox";

/** Read-only event names whose plain payloads may cross into the frame. */
export const SANDBOX_EVENT_WHITELIST: readonly string[] = [
  "vault:changed",
  "file:modified",
  "file:created",
  "file:deleted",
  "file:renamed",
  "file:external-modified",
  "vault:external-changed",
  "metadata:updated",
  "active-file:changed",
  "theme:changed",
];

const SANDBOX_EVENT_SET: ReadonlySet<string> = new Set(SANDBOX_EVENT_WHITELIST);

/** Whether `event` is on the read-only event whitelist. */
export function isAllowedSandboxEvent(event: unknown): event is string {
  return typeof event === "string" && SANDBOX_EVENT_SET.has(event);
}

/**
 * Methods the guest bootstrap may call on the host. `command.invoke` travels
 * in the opposite direction (host to guest) and is listed here so both sides
 * share one method vocabulary.
 */
export type SandboxMethod =
  | "ready"
  | "vault.read"
  | "vault.write"
  | "vault.listFiles"
  | "requestUrl"
  | "clipboard.writeText"
  | "commands.register"
  | "commands.unregister"
  | "statusBar.setText"
  | "statusBar.remove"
  | "events.subscribe"
  | "events.unsubscribe"
  | "command.invoke";

/**
 * Capability required for each method (`ready`, command/status-bar facades and
 * event subscriptions need none; command execution checks the capability
 * declared for that command at registration time).
 */
export const SANDBOX_METHOD_CAPABILITIES: Readonly<
  Record<SandboxMethod, PluginPermission | null>
> = {
  ready: null,
  "vault.read": "vault.read",
  "vault.write": "vault.write",
  "vault.listFiles": "vault.read",
  requestUrl: "network",
  "clipboard.writeText": "clipboard",
  "commands.register": null,
  "commands.unregister": null,
  "statusBar.setText": null,
  "statusBar.remove": null,
  "events.subscribe": null,
  "events.unsubscribe": null,
  "command.invoke": null,
};

/** Plain metadata for a command proxy registered by the guest. */
export interface SandboxCommandMeta {
  name: string;
}

/**
 * Namespace prefix applied to every host-visible command and status bar id
 * owned by one sandbox instance. `pluginId` is encoded so different plugin
 * identities cannot collide on the separator character.
 */
export function sandboxIdPrefix(pluginId: string): string {
  return `sandbox:${encodeURIComponent(pluginId)}:`;
}

/** Map a guest-local id into this instance's namespace. */
function resolveSandboxId(prefix: string, id: string): string {
  if (typeof id !== "string" || id === "" || id.trim() !== id) {
    throw new SandboxProtocolError("sandbox id must be a non-empty string without surrounding whitespace");
  }
  if (/^sandbox:/i.test(id) || id.includes("..") || /[\u0000-\u001f]/.test(id)) {
    throw new SandboxProtocolError("sandbox id contains a reserved prefix or unsafe characters");
  }
  return `${prefix}${id}`;
}

/** Reject absolute paths and parent-directory traversal before a vault call. */
function assertVaultRelativePath(method: string, path: string): void {
  if (path === "" || path === "." || path === ".." || path.startsWith("/") ||
      path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path) ||
      path.split(/[\\/]/).includes("..") || /[\u0000-\u001f]/.test(path)) {
    throw new SandboxProtocolError(`${method} requires a relative path inside the vault`);
  }
}

/** Plain result returned by a composed structured UI bridge request. */
export interface SandboxUiBridgeResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly name: string; readonly message: string };
}

/** Narrow UI bridge surface composed into `SandboxCoreServices`. */
export interface SandboxUiBridgeSurface {
  handleRequest(method: string, params?: unknown): SandboxUiBridgeResult;
  notifyTimerResult(
    fireId: string,
    ok: boolean,
    error?: { name: string; message: string },
  ): boolean;
  disposeAll(): number;
}

/** Narrow, capability-scoped services the main thread opts into handing over. */
export interface SandboxCoreServices {
  readVaultFile(path: string): Promise<string>;
  writeVaultFile(path: string, content: string): Promise<void>;
  requestUrl(params: HttpRequestParams): Promise<HttpResponseData>;
  clipboardWriteText(text: string): Promise<void>;
  /** Register a host-side command proxy; may return a disposer. */
  registerCommand?(id: string, meta: SandboxCommandMeta): (() => void) | void;
  /** Unregister a host-side command proxy when no disposer was returned. */
  unregisterCommand?(id: string): void;
  /** Set (or update) a scoped status bar item. */
  setStatusBarItem?(id: string, text: string): void;
  /** Remove a scoped status bar item. */
  removeStatusBarItem?(id: string): void;
  /** Read-only list of vault file paths. Must return plain strings. */
  listVaultFiles?(): Promise<string[]> | string[];
  /** Subscribe to a whitelisted read-only event with a narrow handler. */
  subscribeEvent?(event: string, handler: (payload: unknown) => void): () => void;
  /** Structured write-bridge methods keyed by RPC method name (composed bridges). */
  readonly writeBridge?: Readonly<Record<string, (params: unknown) => Promise<unknown>>>;
  /** Structured UI-bridge request / timer-result surface (composed bridges). */
  readonly uiBridge?: SandboxUiBridgeSurface;
  /** Synchronous release of composed bridge resources on `dispose()`. */
  disposeBridges?(): void;
}

export interface SandboxHostOptions {
  /** Plugin identity used in denial diagnostics. */
  pluginId: string;
  /** Declared manifest permissions; normalized by `parsePluginPermissions`. */
  declaredPermissions: readonly PluginPermission[] | undefined;
  /**
   * #403: user-revoked capabilities for this plugin (runtime downgrade layer).
   * Read lazily on every gate check so a Settings change denies the next call
   * without restarting the host.
   */
  getRevokedPermissions?: () => readonly PluginPermission[];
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
  /** Extra method→capability entries merged into the host's method table via `Object.hasOwn`. */
  methodCapabilities?: Readonly<Record<string, PluginPermission | null>>;
  /** Distinct envelope type for the structured UI bridge (e.g. `ui.timer.result`). */
  uiMessageType?: string;
  /** Handler for authenticated UI-channel envelopes arriving from the frame. */
  uiMessageHandler?: (envelope: SandboxEnvelope) => void;
  /** Synchronous bridge disposers invoked before iframe teardown. */
  disposeHooks?: ReadonlyArray<() => void>;
  /** Guest-side inline bootstrap defining hidden non-enumerable bridge APIs. */
  guestBridgeBootstrap?: string;
}

export interface SandboxEnvelope {
  type: typeof SANDBOX_MESSAGE_TYPE;
  channel: string;
  id: string;
  direction: "request" | "response" | "event";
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

/** Envelope shape check without validation of the payload's cloneability. */
function asEnvelopeShape(
  value: unknown,
  type: string = SANDBOX_MESSAGE_TYPE,
): SandboxEnvelope | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj["type"] !== type) return null;
  if (typeof obj["channel"] !== "string" || typeof obj["id"] !== "string") return null;
  if (obj["direction"] !== "request" && obj["direction"] !== "response" &&
      obj["direction"] !== "event") return null;
  return obj as unknown as SandboxEnvelope;
}

/**
 * Return a plain object when `value` is a valid envelope, otherwise null.
 * Type and channel are checked before the cloneability walk so a foreign
 * channel carrying a non-cloneable payload cannot be misclassified.
 */
export function parseSandboxEnvelope(
  value: unknown,
  expectedChannel?: string,
  type: string = SANDBOX_MESSAGE_TYPE,
): SandboxEnvelope | null {
  const shape = asEnvelopeShape(value, type);
  if (!shape) return null;
  if (expectedChannel !== undefined && shape.channel !== expectedChannel) return null;
  try {
    assertStructuredCloneable(shape);
  } catch {
    return null;
  }
  return shape;
}

/** Merge own method→capability entries only; prototype keys are never accepted. */
function mergeMethodCapabilities(
  extra?: Readonly<Record<string, PluginPermission | null>>,
): Readonly<Record<string, PluginPermission | null>> {
  const merged: Record<string, PluginPermission | null> = Object.create(null);
  for (const key of Object.keys(SANDBOX_METHOD_CAPABILITIES)) {
    if (Object.hasOwn(SANDBOX_METHOD_CAPABILITIES, key)) {
      merged[key] = SANDBOX_METHOD_CAPABILITIES[key as SandboxMethod];
    }
  }
  if (extra) {
    for (const key of Object.keys(extra)) {
      if (Object.hasOwn(extra, key)) merged[key] = extra[key];
    }
  }
  return Object.freeze(merged);
}

/** Normalize a bridge/protocol error into a plain `{ name, message }` envelope error. */
function toEnvelopeError(err: unknown): { name: string; message: string } {
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const code = typeof obj["code"] === "string" ? obj["code"] : "";
    const name = typeof obj["name"] === "string" ? obj["name"] : "";
    const message = typeof obj["message"] === "string" ? obj["message"] : String(err);
    return { name: code || name || "Error", message };
  }
  return { name: "Error", message: String(err) };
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
 * The guest receives a frozen `geode` facade: `call(method, params)` for
 * structured-cloned host RPC, plus `registerCommand` / `unregisterCommand` and
 * `onEvent` / `offEvent` for keeping handlers inside the frame. Host-initiated
 * `command.invoke` requests call those local handlers and return cloned data;
 * no guest function handle ever crosses the boundary.
 */
export function buildSandboxDocument(options: {
  channel: string;
  timeoutMs: number;
  pluginSource?: string;
  guestBridgeBootstrap?: string;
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
  var guestCommands = Object.create(null);
  var guestEvents = Object.create(null);
  // Best-effort reduction of ambient globals; the frame CSP is the primary guard.
  ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker"]
    .forEach(function (name) { try { delete globalThis[name]; } catch (_) {} });
  function checkCloneable(value) {
    if (typeof globalThis.structuredClone === "function") {
      globalThis.structuredClone(value);
      return;
    }
    var seen = new WeakSet();
    (function visit(v, depth) {
      if (depth > 32) throw new TypeError("payload nesting exceeds 32 levels");
      if (v === null || v === undefined) return;
      var t = typeof v;
      if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return;
      if (t === "function" || t === "symbol") throw new TypeError("payload contains non-cloneable " + t);
      if (t !== "object") throw new TypeError("payload contains an unsupported value");
      if (seen.has(v)) return;
      seen.add(v);
      if (typeof v.nodeType === "number") throw new TypeError("payload contains a DOM node");
      var proto = Object.getPrototypeOf(v);
      var plain = proto === Object.prototype || proto === null || proto === Array.prototype ||
        proto === Date.prototype || proto === RegExp.prototype || proto === Map.prototype ||
        proto === Set.prototype || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
      if (!plain) throw new TypeError("payload contains a non-plain host object");
      if (v instanceof Map) {
        v.forEach(function (entry, key) { visit(key, depth + 1); visit(entry, depth + 1); });
        return;
      }
      if (v instanceof Set) { v.forEach(function (entry) { visit(entry, depth + 1); }); return; }
      Object.keys(v).forEach(function (key) { visit(v[key], depth + 1); });
    })(value, 0);
  }
  function respond(id, ok, result, error) {
    var response = { type: TYPE, channel: CHANNEL, id: id, direction: "response", ok: ok };
    if (ok) response.result = result;
    else response.error = error;
    try {
      if (ok) checkCloneable(result);
      window.parent.postMessage(response, "*");
    } catch (err) {
      window.parent.postMessage({
        type: TYPE, channel: CHANNEL, id: id, direction: "response", ok: false,
        error: {
          name: (err && err.name) || "TypeError",
          message: String((err && err.message) || err)
        }
      }, "*");
    }
  }
  function handleHostCommand(data) {
    var params = (data.params && typeof data.params === "object") ? data.params : {};
    var id = params.id;
    if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(guestCommands, id)) {
      respond(data.id, false, undefined, {
        name: "SandboxProtocolError",
        message: 'unknown guest command "' + String(id) + '"'
      });
      return;
    }
    var handler = guestCommands[id];
    var settled = false;
    var timer = setTimeout(function () {
      finish(false, undefined, {
        name: "SandboxTimeoutError",
        message: 'guest command "' + id + '" timed out after ' + TIMEOUT + 'ms'
      });
    }, TIMEOUT);
    function finish(ok, result, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      respond(data.id, ok, result, error);
    }
    Promise.resolve().then(function () {
      return handler(params.params);
    }).then(function (value) {
      finish(true, value);
    }, function (err) {
      finish(false, undefined, {
        name: (err && err.name) || "Error",
        message: (err && err.message) || String(err)
      });
    });
  }
  function resetGuest() {
    Object.keys(pending).forEach(function (id) {
      var entry = pending[id];
      clearTimeout(entry.timer);
      entry.reject(new Error("sandbox disposed"));
    });
    pending = Object.create(null);
    guestCommands = Object.create(null);
    guestEvents = Object.create(null);
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== TYPE) return;
    if (data.channel !== CHANNEL) return;
    if (data.direction === "response") {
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
      return;
    }
    if (data.direction === "request") {
      if (data.method === "guest.dispose") { resetGuest(); return; }
      if (data.method === "command.invoke") handleHostCommand(data);
      return;
    }
    if (data.direction === "event") {
      var eventParams = data.params || {};
      var listener = guestEvents[eventParams.subscriptionId];
      if (typeof listener === "function") {
        try { listener(eventParams.payload); } catch (_) {}
      }
    }
  });
  function call(method, params) {
    if (typeof method !== "string") return Promise.reject(new TypeError("method must be a string"));
    try { checkCloneable(params); } catch (err) { return Promise.reject(err); }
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
  function registerCommand(id, handler, meta) {
    if (typeof id !== "string" || id === "") return Promise.reject(new TypeError("command id must be a non-empty string"));
    if (typeof handler !== "function") return Promise.reject(new TypeError("command handler must be a function"));
    if (Object.prototype.hasOwnProperty.call(guestCommands, id)) {
      return Promise.reject(new Error('guest command "' + id + '" already registered'));
    }
    guestCommands[id] = handler;
    var payload = { id: id, name: (meta && typeof meta.name === "string" && meta.name) ? meta.name : id };
    if (meta && meta.requiredPermission !== undefined && meta.requiredPermission !== null) {
      payload.requiredPermission = meta.requiredPermission;
    }
    return call("commands.register", payload).then(function () {
      return Object.freeze({ unregister: function () { return unregisterCommand(id); } });
    }, function (err) {
      delete guestCommands[id];
      throw err;
    });
  }
  function unregisterCommand(id) {
    if (typeof id !== "string" || id === "") return Promise.reject(new TypeError("command id must be a non-empty string"));
    return call("commands.unregister", { id: id }).then(function () {
      delete guestCommands[id];
    });
  }
  function onEvent(event, handler) {
    if (typeof event !== "string" || typeof handler !== "function") {
      return Promise.reject(new TypeError("event name and handler are required"));
    }
    return call("events.subscribe", { event: event }).then(function (result) {
      var id = result && result.id;
      if (typeof id !== "string") throw new TypeError("invalid subscription id");
      guestEvents[id] = handler;
      return id;
    });
  }
  function offEvent(id) {
    if (typeof id !== "string" || id === "") return Promise.reject(new TypeError("subscription id must be a non-empty string"));
    return call("events.unsubscribe", { id: id }).then(function () {
      delete guestEvents[id];
    });
  }
  var core = Object.freeze({ call: call });
  var geodeFacade = {
    call: core.call,
    registerCommand: registerCommand,
    unregisterCommand: unregisterCommand,
    onEvent: onEvent,
    offEvent: offEvent
  };
  ${options.guestBridgeBootstrap ?? ""}
  Object.freeze(geodeFacade);
  Object.defineProperty(globalThis, "geode", {
    value: geodeFacade,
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

interface RegisteredCommand {
  requiredPermission: PluginPermission | null;
  disposer?: () => void;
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
  readonly idPrefix: string;
  readonly methodCapabilities: Readonly<Record<string, PluginPermission | null>>;

  private readonly expectedOrigin: string;
  private readonly timeoutMs: number;
  private readonly services: SandboxCoreServices;
  private readonly messageWindow: Window;
  private readonly onDenied?: (err: CapabilityDeniedError) => void;
  private readonly onRejected?: (reason: string) => void;
  private readonly gate: ReturnType<typeof createCapabilityGate>;
  private readonly pending = new Map<string, PendingCall>();
  private readonly registeredCommands = new Map<string, RegisteredCommand>();
  private readonly statusBarIds = new Set<string>();
  private readonly eventSubscriptions = new Map<string, () => void>();
  private seq = 0;
  private eventSubSeq = 0;
  private eventMsgSeq = 0;
  private started = false;
  private disposed = false;
  private readonly listener: (event: MessageEvent) => void;

  constructor(private readonly options: SandboxHostOptions) {
    this.channel = options.channel ?? generateChannel();
    this.idPrefix = sandboxIdPrefix(options.pluginId);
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
      {
        id: options.pluginId,
        source: "external",
        permissions: options.declaredPermissions ?? [],
        revoked: () => options.getRevokedPermissions?.() ?? [],
      },
      (err) => this.onDenied?.(err),
    );
    this.methodCapabilities = mergeMethodCapabilities(options.methodCapabilities);

    const iframe = globalThis.document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", `sandbox:${options.pluginId}`);
    iframe.setAttribute(
      "srcdoc",
      buildSandboxDocument({
        channel: this.channel,
        timeoutMs: this.timeoutMs,
        pluginSource: options.pluginSource,
        guestBridgeBootstrap: options.guestBridgeBootstrap,
      }),
    );
    this.iframe = iframe;
    this.listener = (event: MessageEvent) => {
      void this.handleMessage(event);
    };
  }

  /** Current effective capabilities (re-derived per read so #403 live revocations apply). */
  get effective(): ReadonlySet<PluginPermission> {
    return this.gate.effective;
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

  /** Detach the iframe and clear all pending requests and guest-side state. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.messageWindow.removeEventListener("message", this.listener);
    for (const dispose of this.options.disposeHooks ?? []) {
      try {
        dispose();
      } catch {
        // Keep tearing down the remaining bridges.
      }
    }
    try {
      this.services.disposeBridges?.();
    } catch {
      // Keep tearing down the remaining resources.
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new SandboxProtocolError("sandbox disposed"));
      this.pending.delete(id);
    }
    const hadGuestState = this.registeredCommands.size > 0 ||
      this.statusBarIds.size > 0 || this.eventSubscriptions.size > 0;
    if (hadGuestState) {
      try {
        this.postToGuest({
          type: SANDBOX_MESSAGE_TYPE,
          channel: this.channel,
          id: "dispose",
          direction: "request",
          method: "guest.dispose",
        });
      } catch {
        // Iframe teardown below still releases the guest realm.
      }
    }
    for (const [id, entry] of this.registeredCommands) {
      try {
        if (entry.disposer) entry.disposer();
        else this.services.unregisterCommand?.(id);
      } catch {
        // Keep tearing down the remaining contributions.
      }
    }
    this.registeredCommands.clear();
    for (const id of this.statusBarIds) {
      try {
        this.services.removeStatusBarItem?.(id);
      } catch {
        // Keep tearing down the remaining contributions.
      }
    }
    this.statusBarIds.clear();
    for (const dispose of this.eventSubscriptions.values()) {
      try {
        dispose();
      } catch {
        // Keep tearing down the remaining contributions.
      }
    }
    this.eventSubscriptions.clear();
    this.iframe.remove();
  }

  /** Host-initiated request with correlation id and timeout. */
  callGuest(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (method === "command.invoke") {
      return Promise.reject(new SandboxProtocolError("use invokeGuestCommand for command.invoke"));
    }
    return this.sendRequest(method, params, timeoutMs);
  }

  private sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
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

  /** Map a guest-local command or status bar id to its host-visible scoped id. */
  scopeSandboxId(id: string): string {
    return resolveSandboxId(this.idPrefix, id);
  }

  /**
   * Execute a command registered by the guest on the host side. The capability
   * declared for the command is enforced here before any message enters the
   * frame; undeclared capabilities never reach the guest handler. `id` is the
   * guest-local id and is resolved into this instance's namespace.
   */
  async invokeGuestCommand(
    id: string,
    params?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    if (this.disposed) throw new SandboxProtocolError("sandbox disposed");
    const scopedId = this.scopeSandboxId(id);
    const entry = this.registeredCommands.get(scopedId);
    if (!entry) throw new SandboxProtocolError(`unknown sandbox command "${id}"`);
    if (entry.requiredPermission !== null) this.gate.check(entry.requiredPermission);
    assertStructuredCloneable(params);
    return this.sendRequest("command.invoke", { id, params }, timeoutMs);
  }

  /**
   * Validate and dispatch one incoming `message` event. Untrusted events are
   * dropped with an observable reason and never reach a capability handler.
   */
  async handleMessage(event: MessageEvent): Promise<void> {
    // The host window sees all page traffic. Ignore anything that is not this
    // bridge's protocol before recording any rejection reason, so unrelated
    // messages cannot overwrite the plugin's current diagnostics.
    const uiType = this.options.uiMessageType;
    if (uiType && event.data !== null && typeof event.data === "object" &&
        (event.data as Record<string, unknown>)["type"] === uiType) {
      this.handleUiMessage(event, uiType);
      return;
    }
    const shape = asEnvelopeShape(event.data);
    if (!shape) return;
    const foreignChannel = shape.channel !== this.channel;
    if (!this.started || this.disposed) {
      this.onRejected?.("not-started");
      return;
    }
    const source = this.iframe.contentWindow;
    if (!source || event.source !== source) {
      // Another sandbox instance uses its own channel; stay silent on it.
      if (!foreignChannel) this.onRejected?.("source");
      return;
    }
    if (!isAllowedSandboxOrigin(event.origin, this.expectedOrigin)) {
      this.onRejected?.("origin");
      return;
    }
    if (foreignChannel) {
      this.onRejected?.("channel");
      return;
    }
    const envelope = parseSandboxEnvelope(event.data, this.channel);
    if (!envelope) {
      // Same channel, source and origin, but a non-cloneable payload.
      this.onRejected?.("payload");
      this.postToGuest({
        type: SANDBOX_MESSAGE_TYPE,
        channel: this.channel,
        id: shape.id,
        direction: "response",
        ok: false,
        error: { name: "TypeError", message: "payload is not structured-cloneable" },
      });
      return;
    }
    if (envelope.direction === "event") {
      this.onRejected?.("direction");
      return;
    }
    if (envelope.direction === "response") {
      this.resolvePending(envelope);
      return;
    }
    await this.handleRequest(envelope);
  }

  /**
   * Authenticate a structured UI-bridge envelope with the same source, origin,
   * channel and cloneability checks as the core protocol before dispatching it.
   */
  private handleUiMessage(event: MessageEvent, uiType: string): void {
    const shape = asEnvelopeShape(event.data, uiType);
    if (!shape) return;
    if (!this.started || this.disposed) {
      this.onRejected?.("not-started");
      return;
    }
    const source = this.iframe.contentWindow;
    if (!source || event.source !== source) {
      if (shape.channel === this.channel) this.onRejected?.("source");
      return;
    }
    if (!isAllowedSandboxOrigin(event.origin, this.expectedOrigin)) {
      this.onRejected?.("origin");
      return;
    }
    if (shape.channel !== this.channel) {
      this.onRejected?.("channel");
      return;
    }
    const envelope = parseSandboxEnvelope(event.data, this.channel, uiType);
    if (!envelope) {
      this.onRejected?.("payload");
      this.postToGuest({
        type: SANDBOX_MESSAGE_TYPE,
        channel: this.channel,
        id: shape.id,
        direction: "response",
        ok: false,
        error: { name: "TypeError", message: "payload is not structured-cloneable" },
      });
      return;
    }
    this.options.uiMessageHandler?.(envelope);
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
      if (typeof envelope.method !== "string" || !this.isSandboxMethod(envelope.method)) {
        throw new SandboxProtocolError(`unknown sandbox method "${String(envelope.method)}"`);
      }
      const method = envelope.method;
      if (method === "command.invoke") {
        throw new SandboxProtocolError("command.invoke is host-to-guest only");
      }
      const capability = this.methodCapabilities[method];
      if (capability !== null) this.gate.check(capability);
      assertStructuredCloneable(envelope.params);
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
      const error = toEnvelopeError(err);
      // Composed bridge methods use the bridge error-code vocabulary in both
      // envelope errors and structured `{ ok: false, code, message }` results.
      if (err instanceof CapabilityDeniedError &&
          typeof envelope.method === "string" &&
          Object.hasOwn(this.methodCapabilities, envelope.method) &&
          !Object.hasOwn(SANDBOX_METHOD_CAPABILITIES, envelope.method)) {
        error.name = "CAPABILITY_DENIED";
      }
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

  /** Own-method check against the merged core + composed bridge capability table. */
  private isSandboxMethod(method: string): boolean {
    return Object.hasOwn(this.methodCapabilities, method);
  }

  private unregisterCommand(id: string): void {
    const entry = this.registeredCommands.get(id);
    if (!entry) return;
    this.registeredCommands.delete(id);
    if (entry.disposer) entry.disposer();
    else this.services.unregisterCommand?.(id);
  }

  private async invoke(method: string, params: unknown): Promise<unknown> {
    const writeBridge = this.services.writeBridge;
    if (writeBridge && Object.hasOwn(this.methodCapabilities, method) &&
        !Object.hasOwn(SANDBOX_METHOD_CAPABILITIES, method)) {
      const handler = Object.hasOwn(writeBridge, method) ? writeBridge[method] : undefined;
      if (handler) {
        const outcome = await handler(params);
        // Structured business outcomes stay as `{ ok, code, message }` results;
        // transport/capability failures become plain envelope errors with the
        // same code in `name`, so the two shapes never contradict each other.
        if (outcome && typeof outcome === "object" && (outcome as { ok?: unknown }).ok === false) {
          const code = (outcome as { code?: unknown }).code;
          if (code === "CAPABILITY_DENIED" || code === "UNKNOWN_METHOD") {
            throw toEnvelopeError(outcome);
          }
        }
        return outcome;
      }
    }
    const uiBridge = this.services.uiBridge;
    if (uiBridge && Object.hasOwn(this.methodCapabilities, method) &&
        !Object.hasOwn(SANDBOX_METHOD_CAPABILITIES, method)) {
      const response = uiBridge.handleRequest(method, params);
      if (!response.ok) throw toEnvelopeError(response.error ?? new Error("sandbox UI request failed"));
      return response.result ?? null;
    }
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
      assertVaultRelativePath("vault.read", path);
      return this.services.readVaultFile(path);
    }
    if (method === "vault.write") {
      const path = obj?.["path"];
      const content = obj?.["content"];
      if (typeof path !== "string" || path === "" || typeof content !== "string") {
        throw new SandboxProtocolError("vault.write requires string path and content");
      }
      assertVaultRelativePath("vault.write", path);
      await this.services.writeVaultFile(path, content);
      return null;
    }
    if (method === "vault.listFiles") {
      if (params !== undefined && params !== null) {
        throw new SandboxProtocolError("vault.listFiles takes no parameters");
      }
      if (!this.services.listVaultFiles) {
        throw new SandboxProtocolError("vault file listing is unavailable");
      }
      const files = await this.services.listVaultFiles();
      if (!Array.isArray(files) || !files.every((f) => typeof f === "string")) {
        throw new SandboxProtocolError("vault.listFiles must return an array of strings");
      }
      return [...files];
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
    if (method === "commands.register") {
      const id = obj?.["id"];
      const name = obj?.["name"];
      const requiredPermission = obj?.["requiredPermission"];
      if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") {
        throw new SandboxProtocolError("commands.register requires string id and name");
      }
      if (Object.hasOwn(obj as Record<string, unknown>, "hotkey")) {
        throw new SandboxProtocolError("commands.register does not allow global hotkeys");
      }
      const scopedId = this.scopeSandboxId(id);
      let capability: PluginPermission | null = null;
      if (requiredPermission !== undefined && requiredPermission !== null) {
        if (typeof requiredPermission !== "string" ||
            !(PLUGIN_PERMISSIONS as readonly string[]).includes(requiredPermission)) {
          throw new SandboxProtocolError("commands.register requires a recognized requiredPermission");
        }
        capability = requiredPermission as PluginPermission;
        // Registration itself does not grant a capability: reject up front when
        // the command asks for one the manifest did not declare, before it can
        // enter the host command table.
        this.gate.check(capability);
      }
      if (!this.services.registerCommand) {
        throw new SandboxProtocolError("command registration is unavailable");
      }
      if (this.registeredCommands.has(scopedId)) {
        throw new SandboxProtocolError(`sandbox command "${id}" is already registered`);
      }
      const meta: SandboxCommandMeta = { name };
      const disposer = this.services.registerCommand(scopedId, meta);
      this.registeredCommands.set(scopedId, {
        requiredPermission: capability,
        disposer: typeof disposer === "function" ? disposer : undefined,
      });
      return { id };
    }
    if (method === "commands.unregister") {
      const id = obj?.["id"];
      if (typeof id !== "string" || id === "") {
        throw new SandboxProtocolError("commands.unregister requires a non-empty string id");
      }
      this.unregisterCommand(this.scopeSandboxId(id));
      return null;
    }
    if (method === "statusBar.setText") {
      const id = obj?.["id"];
      const text = obj?.["text"];
      if (typeof id !== "string" || id === "" || typeof text !== "string") {
        throw new SandboxProtocolError("statusBar.setText requires string id and text");
      }
      const scopedId = this.scopeSandboxId(id);
      if (!this.services.setStatusBarItem) {
        throw new SandboxProtocolError("status bar is unavailable");
      }
      this.services.setStatusBarItem(scopedId, text);
      this.statusBarIds.add(scopedId);
      return null;
    }
    if (method === "statusBar.remove") {
      const id = obj?.["id"];
      if (typeof id !== "string" || id === "") {
        throw new SandboxProtocolError("statusBar.remove requires a non-empty string id");
      }
      const scopedId = this.scopeSandboxId(id);
      this.statusBarIds.delete(scopedId);
      this.services.removeStatusBarItem?.(scopedId);
      return null;
    }
    if (method === "events.subscribe") {
      const event = obj?.["event"];
      if (!isAllowedSandboxEvent(event)) {
        throw new SandboxProtocolError(`unknown sandbox event "${String(event)}"`);
      }
      if (!this.services.subscribeEvent) {
        throw new SandboxProtocolError("event subscription is unavailable");
      }
      const subscriptionId = `s:${++this.eventSubSeq}`;
      const disposer = this.services.subscribeEvent(event, (payload) => {
        if (this.disposed || !this.started || !this.eventSubscriptions.has(subscriptionId)) return;
        try {
          assertStructuredCloneable(payload);
          this.postToGuest({
            type: SANDBOX_MESSAGE_TYPE,
            channel: this.channel,
            id: `e:${++this.eventMsgSeq}`,
            direction: "event",
            method: "events.notify",
            params: { subscriptionId, event, payload },
          });
        } catch {
          this.onRejected?.("event-payload");
        }
      });
      this.eventSubscriptions.set(subscriptionId, disposer);
      return { id: subscriptionId, event };
    }
    if (method === "events.unsubscribe") {
      const id = obj?.["id"];
      if (typeof id !== "string" || id === "") {
        throw new SandboxProtocolError("events.unsubscribe requires a non-empty string id");
      }
      const disposer = this.eventSubscriptions.get(id);
      if (disposer) {
        this.eventSubscriptions.delete(id);
        disposer();
      }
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

  /** Send a structured UI-bridge envelope (e.g. `ui.timer.fire`) into the frame. */
  postToGuestUi(envelope: unknown): void {
    if (this.disposed) return;
    assertStructuredCloneable(envelope);
    const targetOrigin = this.expectedOrigin === "null" ? "*" : this.expectedOrigin;
    this.iframe.contentWindow?.postMessage(envelope, targetOrigin);
  }
}
