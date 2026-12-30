/**
 * Composable iframe bridge for network and clipboard capabilities.
 *
 * The host hands over two narrow functions that accept and return plain
 * structured-clone data. The guest exposes a frozen facade whose methods
 * travel through `geode.call`, with capability checks and payload validation
 * before any RPC. Native `fetch`, `XMLHttpRequest`, clipboard objects,
 * `Response` instances and stack traces never cross the frame boundary.
 *
 * This module is self-contained: it does not alter existing loading paths.
 */
import { httpRequest, type HttpRequestParams, type HttpResponseData } from "@core/net";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import {
  assertStructuredCloneable,
  SANDBOX_METHOD_CAPABILITIES,
  SandboxProtocolError,
  type SandboxCoreServices,
  type SandboxMethod,
} from "@core/pluginSandbox";
import { PLUGIN_PERMISSIONS, type PluginPermission } from "@core/pluginPermissions";

/** Stable error codes carried in the envelope `name` field or as `{ code, message }`. */
export const SANDBOX_NETWORK_ERROR_CODES = Object.freeze({
  INVALID_PARAMS: "SANDBOX_NETWORK_INVALID_PARAMS",
  INVALID_URL: "SANDBOX_NETWORK_INVALID_URL",
  NON_CLONEABLE: "SANDBOX_NETWORK_NON_CLONEABLE",
  CAPABILITY_DENIED: "SANDBOX_NETWORK_CAPABILITY_DENIED",
  DISPOSED: "SANDBOX_NETWORK_DISPOSED",
  PROTOCOL: "SANDBOX_NETWORK_PROTOCOL",
  TRANSPORT: "SANDBOX_NETWORK_TRANSPORT",
  CLIPBOARD_UNAVAILABLE: "SANDBOX_NETWORK_CLIPBOARD_UNAVAILABLE",
  CLIPBOARD_FAILED: "SANDBOX_NETWORK_CLIPBOARD_FAILED",
} as const);

export type SandboxNetworkErrorCode =
  (typeof SANDBOX_NETWORK_ERROR_CODES)[keyof typeof SANDBOX_NETWORK_ERROR_CODES];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(SANDBOX_NETWORK_ERROR_CODES));

/** Pure data error contract exchanged between host and guest. */
export interface SandboxNetworkErrorData {
  readonly code: SandboxNetworkErrorCode;
  readonly message: string;
}

/** Shape accepted by the existing frame envelope's `error` field. */
export interface SandboxNetworkEnvelopeError {
  /** Stable error code; `name` is the envelope's code slot. */
  readonly name: SandboxNetworkErrorCode;
  readonly message: string;
}

/** Method-to-capability mapping exposed by the bridge facades. */
export const SANDBOX_NETWORK_CAPABILITIES = Object.freeze({
  requestUrl: "network",
  "clipboard.writeText": "clipboard",
} as const satisfies Readonly<Record<"requestUrl" | "clipboard.writeText", PluginPermission>>);

/** Verify the bridge capability map agrees with the frame RPC capability map. */
export function hasCompleteSandboxNetworkCapabilityMapping(): boolean {
  return Object.entries(SANDBOX_NETWORK_CAPABILITIES).every(([method, permission]) =>
    SANDBOX_METHOD_CAPABILITIES[method as SandboxMethod] === permission,
  );
}

/** Error whose `name` is a stable code; `stack` is never transmitted. */
export class SandboxNetworkError extends Error {
  readonly code: SandboxNetworkErrorCode;

  constructor(code: SandboxNetworkErrorCode, message: string) {
    super(message);
    this.name = code;
    this.code = code;
  }

  toData(): SandboxNetworkErrorData {
    return { code: this.code, message: this.message };
  }
}

function sanitizeMessage(raw: unknown): string {
  let text = "";
  if (raw !== null && raw !== undefined && typeof raw === "object" && "message" in raw) {
    const message = (raw as { readonly message?: unknown }).message;
    if (typeof message === "string") text = message;
  } else if (typeof raw === "string") {
    text = raw;
  }
  if (text === "") {
    try {
      text = String(raw);
    } catch {
      text = "sandbox network request failed";
    }
  }
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 512);
  return cleaned || "sandbox network request failed";
}

function resolveErrorCode(
  error: unknown,
  fallbackCode: SandboxNetworkErrorCode,
): SandboxNetworkErrorCode {
  if (error === null || typeof error !== "object") return fallbackCode;
  if (error instanceof SandboxNetworkError) return error.code;
  const obj = error as Record<string, unknown>;
  const name = typeof obj["name"] === "string" ? obj["name"] : "";
  const code = typeof obj["code"] === "string" ? obj["code"] : "";
  const known = ERROR_CODE_SET.has(code) ? code : ERROR_CODE_SET.has(name) ? name : "";
  if (known !== "") return known as SandboxNetworkErrorCode;
  if (error instanceof CapabilityDeniedError || name === "CapabilityDeniedError") {
    return SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED;
  }
  const message = typeof obj["message"] === "string" ? obj["message"] : "";
  if (name === "SandboxProtocolError" || name === "SandboxTimeoutError" ||
      error instanceof SandboxProtocolError) {
    return /http\/https|url/i.test(message)
      ? SANDBOX_NETWORK_ERROR_CODES.INVALID_URL
      : SANDBOX_NETWORK_ERROR_CODES.PROTOCOL;
  }
  if (error instanceof TypeError || name === "TypeError") {
    if (/cloneable|nesting|host object|DOM node|unsupported value/.test(message)) {
      return SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE;
    }
    if (/url scheme/.test(message)) return SANDBOX_NETWORK_ERROR_CODES.INVALID_URL;
  }
  return fallbackCode;
}

/** Normalize any host/guest exception into a stable plain `{ name, message }`. */
export function normalizeSandboxNetworkError(
  error: unknown,
  fallbackCode: SandboxNetworkErrorCode = SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
): SandboxNetworkEnvelopeError {
  return { name: resolveErrorCode(error, fallbackCode), message: sanitizeMessage(error) };
}

/** Convert an exception into the pure `{ code, message }` error contract. */
export function toSandboxNetworkErrorData(
  error: unknown,
  fallbackCode: SandboxNetworkErrorCode = SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
): SandboxNetworkErrorData {
  const normalized = normalizeSandboxNetworkError(error, fallbackCode);
  return { code: normalized.name, message: normalized.message };
}

function toBridgeError(
  error: unknown,
  fallbackCode: SandboxNetworkErrorCode,
): SandboxNetworkError {
  const normalized = normalizeSandboxNetworkError(error, fallbackCode);
  return new SandboxNetworkError(normalized.name, normalized.message);
}

function assertCloneable(value: unknown): void {
  try {
    assertStructuredCloneable(value);
  } catch (err) {
    throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE);
  }
}

/** Accept only absolute http/https URLs with no surrounding whitespace. */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.trim() !== value) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const REQUEST_PARAM_KEYS: ReadonlySet<string> = new Set([
  "url",
  "method",
  "headers",
  "contentType",
  "bodyText",
  "bodyBase64",
]);

/** Validate and copy `HttpRequestParams` as plain cloneable data. */
function assertSandboxNetworkParams(params: unknown): HttpRequestParams {
  assertCloneable(params);
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      "requestUrl requires a plain parameter object",
    );
  }
  const obj = params as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!REQUEST_PARAM_KEYS.has(key)) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
        `requestUrl rejects unknown parameter "${key}"`,
      );
    }
  }
  if (!isHttpUrl(obj["url"])) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.INVALID_URL,
      "requestUrl requires an absolute http/https url",
    );
  }
  const out: HttpRequestParams = { url: obj["url"] };
  for (const key of ["method", "contentType", "bodyText", "bodyBase64"] as const) {
    const value = obj[key];
    if (value !== undefined && typeof value !== "string") {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
        `requestUrl "${key}" must be a string`,
      );
    }
    if (typeof value === "string") out[key] = value;
  }
  const headers = obj["headers"];
  if (headers !== undefined) {
    if (headers === null || typeof headers !== "object" || Array.isArray(headers)) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
        'requestUrl "headers" must be a plain record of strings',
      );
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new SandboxNetworkError(
          SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
          `requestUrl header "${key}" must be a string`,
        );
      }
      clean[key] = value;
    }
    out.headers = clean;
  }
  if (out.bodyText !== undefined && out.bodyBase64 !== undefined) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
      "requestUrl accepts only one of bodyText and bodyBase64",
    );
  }
  return out;
}

/** Copy a transport result into a plain `HttpResponseData` with no live objects. */
function normalizeHttpResponseData(value: unknown): HttpResponseData {
  try {
    assertStructuredCloneable(value);
  } catch {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      "network transport returned a non-cloneable response",
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      "network transport returned an invalid response",
    );
  }
  const obj = value as Record<string, unknown>;
  const status = obj["status"];
  const bodyBase64 = obj["bodyBase64"];
  const headers = obj["headers"];
  if (typeof status !== "number" || !Number.isFinite(status) || typeof bodyBase64 !== "string" ||
      headers === null || typeof headers !== "object" || Array.isArray(headers)) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
      "network transport returned an invalid response",
    );
  }
  const cleanHeaders: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof headerValue !== "string") {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.TRANSPORT,
        "network transport returned a non-string response header",
      );
    }
    cleanHeaders[key] = headerValue;
  }
  return { status, headers: cleanHeaders, bodyBase64 };
}

interface PendingEntry {
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Tracks in-flight operations so `dispose()` never leaves a hanging promise. */
class PendingTracker {
  private readonly entries = new Map<number, PendingEntry>();
  private seq = 0;
  private disposed = false;

  get size(): number {
    return this.entries.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  run<T>(
    operation: () => Promise<T>,
    timeoutMs: number,
    timeoutCode: SandboxNetworkErrorCode,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      ));
    }
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        const entry = this.entries.get(id);
        if (entry) clearTimeout(entry.timer);
        this.entries.delete(id);
        settle();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new SandboxNetworkError(
          timeoutCode,
          `sandbox network operation timed out after ${timeoutMs}ms`,
        )));
      }, timeoutMs);
      this.entries.set(id, {
        reject: (err) => finish(() => reject(err)),
        timer,
      });
      try {
        Promise.resolve().then(operation).then(
          (value) => finish(() => resolve(value)),
          (err: unknown) => finish(() => reject(toBridgeError(err, timeoutCode))),
        );
      } catch (err) {
        finish(() => reject(toBridgeError(err, timeoutCode)));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.reject(new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      ));
    }
    this.entries.clear();
  }
}

/** Minimal host-side dependency surface used by the narrow services. */
export interface SandboxNetworkApp {
  readonly requestUrl?: (params: HttpRequestParams) => Promise<HttpResponseData>;
  readonly clipboard?: { readonly writeText: (text: string) => Promise<void> };
}

/** Narrow host services, structurally compatible with `SandboxCoreServices`. */
export interface SandboxNetworkServices
  extends Pick<SandboxCoreServices, "requestUrl" | "clipboardWriteText"> {
  /** Reject all in-flight operations and prevent new ones. */
  dispose(): void;
  /** Number of in-flight operations (observability only). */
  readonly pendingCount: number;
}

export interface SandboxNetworkServiceOptions {
  /** Per-operation timeout in milliseconds (default 10000). */
  timeoutMs?: number;
}

/**
 * Host-side service factory. The returned object exposes exactly the two
 * narrow RPC methods as its enumerable surface; `fetch`, `XMLHttpRequest` and
 * native clipboard handles stay on the host and are never handed out.
 */
export function createSandboxNetworkServices(
  app: SandboxNetworkApp | null | undefined,
  options: SandboxNetworkServiceOptions = {},
): SandboxNetworkServices {
  const tracker = new PendingTracker();
  const timeoutMs = options.timeoutMs ?? 10000;

  const requestUrl = (params: HttpRequestParams): Promise<HttpResponseData> =>
    tracker.run(async () => {
      const normalized = assertSandboxNetworkParams(params);
      const transport = app?.requestUrl ?? ((p: HttpRequestParams) => httpRequest(p));
      let raw: unknown;
      try {
        raw = await transport(normalized);
      } catch (err) {
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.TRANSPORT);
      }
      return normalizeHttpResponseData(raw);
    }, timeoutMs, SANDBOX_NETWORK_ERROR_CODES.TRANSPORT);

  const clipboardWriteText = (text: string): Promise<void> =>
    tracker.run(async () => {
      if (typeof text !== "string") {
        throw new SandboxNetworkError(
          SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
          "clipboard.writeText requires a string text",
        );
      }
      assertCloneable(text);
      const nativeClipboard = globalThis.navigator?.clipboard;
      const writer = app?.clipboard?.writeText ?? nativeClipboard?.writeText?.bind(nativeClipboard);
      if (typeof writer !== "function") {
        throw new SandboxNetworkError(
          SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_UNAVAILABLE,
          "clipboard is unavailable in this context",
        );
      }
      try {
        await writer(text);
      } catch (err) {
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED);
      }
    }, timeoutMs, SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED);

  const services: SandboxNetworkServices = {
    requestUrl,
    clipboardWriteText,
    dispose: () => tracker.dispose(),
    get pendingCount(): number {
      return tracker.size;
    },
  };
  Object.defineProperties(services, {
    dispose: { enumerable: false },
    pendingCount: { enumerable: false },
  });
  return Object.freeze(services);
}

/** Narrow guest-side RPC handle provided by the frame bootstrap. */
export interface SandboxNetworkGeode {
  call(method: string, params?: unknown): Promise<unknown>;
}

export interface SandboxNetworkApiOptions {
  /** Pre-known effective permissions; skips the `ready` capability probe. */
  effectivePermissions?: readonly PluginPermission[];
  /** Per-operation timeout in milliseconds (default 3000). */
  timeoutMs?: number;
}

/** Frozen guest-side facade for network and clipboard writes. */
export interface SandboxNetworkApi {
  readonly requestUrl: (request: string | HttpRequestParams) => Promise<HttpResponseData>;
  readonly clipboard: {
    readonly writeText: (text: string) => Promise<void>;
  };
  dispose(): void;
  readonly pendingCount: number;
}

function parseEffectivePermissions(value: unknown): ReadonlySet<PluginPermission> {
  try {
    assertStructuredCloneable(value);
  } catch {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.PROTOCOL,
      "invalid capability response",
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.PROTOCOL,
      "invalid capability response",
    );
  }
  const effective = (value as Record<string, unknown>)["effective"];
  if (!Array.isArray(effective) || !effective.every((item) => typeof item === "string")) {
    throw new SandboxNetworkError(
      SANDBOX_NETWORK_ERROR_CODES.PROTOCOL,
      "invalid capability list",
    );
  }
  return new Set(
    effective.filter((item): item is PluginPermission =>
      (PLUGIN_PERMISSIONS as readonly string[]).includes(item),
    ),
  );
}

/**
 * Guest-side facade. Capability declarations and payload cloneability are
 * checked before any RPC reaches the host; all replies are plain data.
 */
export function installSandboxNetworkApi(
  geode: SandboxNetworkGeode,
  options: SandboxNetworkApiOptions = {},
): SandboxNetworkApi {
  const tracker = new PendingTracker();
  const timeoutMs = options.timeoutMs ?? 3000;
  let effective: ReadonlySet<PluginPermission> | null = options.effectivePermissions
    ? new Set(options.effectivePermissions)
    : null;
  let readyPromise: Promise<ReadonlySet<PluginPermission>> | null = null;

  const requireCapability = async (permission: PluginPermission): Promise<void> => {
    if (tracker.isDisposed) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      );
    }
    if (effective === null) {
      readyPromise ??= geode.call("ready").then(parseEffectivePermissions, (err: unknown) => {
        readyPromise = null;
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.PROTOCOL);
      });
      try {
        effective = await readyPromise;
      } catch (err) {
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.PROTOCOL);
      }
    }
    if (tracker.isDisposed) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      );
    }
    if (!effective.has(permission)) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED,
        `sandbox capability "${permission}" is not declared`,
      );
    }
  };

  const requestUrl = async (request: string | HttpRequestParams): Promise<HttpResponseData> => {
    if (tracker.isDisposed) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      );
    }
    const params = assertSandboxNetworkParams(typeof request === "string" ? { url: request } : request);
    return tracker.run(async () => {
      await requireCapability("network");
      if (tracker.isDisposed) {
        throw new SandboxNetworkError(
          SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
          "sandbox network bridge is disposed",
        );
      }
      let raw: unknown;
      try {
        raw = await geode.call("requestUrl", params);
      } catch (err) {
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.TRANSPORT);
      }
      return normalizeHttpResponseData(raw);
    }, timeoutMs, SANDBOX_NETWORK_ERROR_CODES.TRANSPORT);
  };

  const writeText = async (text: string): Promise<void> => {
    if (tracker.isDisposed) {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
        "sandbox network bridge is disposed",
      );
    }
    if (typeof text !== "string") {
      throw new SandboxNetworkError(
        SANDBOX_NETWORK_ERROR_CODES.INVALID_PARAMS,
        "clipboard.writeText requires a string text",
      );
    }
    assertCloneable(text);
    return tracker.run(async () => {
      await requireCapability("clipboard");
      if (tracker.isDisposed) {
        throw new SandboxNetworkError(
          SANDBOX_NETWORK_ERROR_CODES.DISPOSED,
          "sandbox network bridge is disposed",
        );
      }
      try {
        await geode.call("clipboard.writeText", { text });
      } catch (err) {
        throw toBridgeError(err, SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED);
      }
    }, timeoutMs, SANDBOX_NETWORK_ERROR_CODES.CLIPBOARD_FAILED);
  };

  const api: SandboxNetworkApi = {
    requestUrl,
    clipboard: Object.freeze({ writeText }),
    dispose: () => {
      tracker.dispose();
      readyPromise = null;
    },
    get pendingCount(): number {
      return tracker.size;
    },
  };
  Object.defineProperties(api, {
    dispose: { enumerable: false },
    pendingCount: { enumerable: false },
  });
  return Object.freeze(api);
}
