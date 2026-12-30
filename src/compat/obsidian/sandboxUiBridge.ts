/**
 * Phase 3 batch 2.4: cross-frame UI handle table and release protocol for
 * sandboxed Obsidian-compatible plugins (issue #236).
 *
 * This module is self-contained and does not alter the existing loading path.
 * A future composite with `SandboxHost` can route `SANDBOX_UI_MESSAGE_TYPE`
 * envelopes to `SandboxUiServices.handleRequest` / `notifyTimerResult` and
 * deliver `ui.timer.fire` events to `SandboxUiApi.handleMessage`.
 *
 * Boundary contract:
 *  - Only structured-cloneable plain data crosses the iframe boundary.
 *  - Host-side DOM nodes, live objects and functions never cross; guest-side
 *    callbacks stay inside their own realm and are driven by handle id.
 *  - Every contribution owns one namespaced handle with an idempotent disposer;
 *    `releaseHandle` and `disposeAll` guarantee no residual timers or renders.
 */
import {
  assertStructuredCloneable,
  SANDBOX_MESSAGE_TYPE,
  sandboxIdPrefix,
} from "@core/pluginSandbox";
import type { PluginPermission } from "@core/pluginPermissions";

export { assertStructuredCloneable };

/** Distinct envelope type so core `SandboxHost` traffic is never misrouted. */
export const SANDBOX_UI_MESSAGE_TYPE = "adkm-plugin-sandbox-ui";

/** UI methods a sandboxed guest may request from the host. */
export type SandboxUiMethod =
  | "ui.statusBar.setText"
  | "ui.statusBar.remove"
  | "ui.notice.show"
  | "ui.panel.set"
  | "ui.panel.remove"
  | "ui.view.register"
  | "ui.settingTab.register"
  | "ui.timer.register"
  | "ui.timer.result"
  | "ui.releaseHandle"
  | "ui.disposeAll"
  | "ui.handles.list";

/**
 * Capability required for each UI method. UI contributions require no vault,
 * network or clipboard permission, matching the core status-bar / command
 * registration facades; enforcement still happens on the host side.
 */
export const SANDBOX_UI_METHOD_CAPABILITIES: Readonly<
  Record<SandboxUiMethod, PluginPermission | null>
> = Object.freeze({
  "ui.statusBar.setText": null,
  "ui.statusBar.remove": null,
  "ui.notice.show": null,
  "ui.panel.set": null,
  "ui.panel.remove": null,
  "ui.view.register": null,
  "ui.settingTab.register": null,
  "ui.timer.register": null,
  "ui.timer.result": null,
  "ui.releaseHandle": null,
  "ui.disposeAll": null,
  "ui.handles.list": null,
});

/** Kinds of host-held contributions tracked in the handle table. */
export type SandboxUiHandleKind =
  | "status-bar"
  | "notice"
  | "panel"
  | "view"
  | "setting-tab"
  | "timer";

/** Observable protocol error codes for both host and guest sides. */
export type SandboxUiErrorCode =
  | "UNBRIDGED_DOM_API"
  | "NON_CLONEABLE_PAYLOAD"
  | "INVALID_DESCRIPTION"
  | "INVALID_HANDLE"
  | "HANDLE_LIMIT"
  | "TIMEOUT"
  | "TRANSPORT_UNAVAILABLE"
  | "UNKNOWN_METHOD"
  | "DISPOSED";

/** Handle-reclamation contract shared by the host services and guest facade. */
export const SANDBOX_UI_HANDLE_CONTRACT = Object.freeze({
  messageType: SANDBOX_UI_MESSAGE_TYPE,
  coreMessageType: SANDBOX_MESSAGE_TYPE,
  version: 1,
  handleKinds: Object.freeze<SandboxUiHandleKind[]>([
    "status-bar",
    "notice",
    "panel",
    "view",
    "setting-tab",
    "timer",
  ]),
  releaseMethod: "ui.releaseHandle" satisfies SandboxUiMethod,
  disposeAllMethod: "ui.disposeAll" satisfies SandboxUiMethod,
  timerFireMethod: "ui.timer.fire",
  timerResultMethod: "ui.timer.result" satisfies SandboxUiMethod,
  maxHandlesPerInstance: 256,
  defaultCallbackTimeoutMs: 1000,
  minIntervalMs: 16,
  maxIntervalMs: 60000,
  maxTextLength: 4096,
  idempotentRelease: true,
});

/** Error thrown when a UI bridge request violates the cross-frame contract. */
export class SandboxUiProtocolError extends Error {
  readonly code: SandboxUiErrorCode;

  constructor(code: SandboxUiErrorCode, message: string) {
    super(message);
    this.name = "SandboxUiProtocolError";
    this.code = code;
  }
}

/** Error reported when a forwarded callback fails to settle within its budget. */
export class SandboxUiTimeoutError extends SandboxUiProtocolError {
  constructor(method: string, timeoutMs: number) {
    super("TIMEOUT", `sandbox UI callback "${method}" timed out after ${timeoutMs}ms`);
    this.name = "SandboxUiTimeoutError";
  }
}

/** Minimal structured UI description host-rendered on behalf of the frame. */
export interface SandboxUiDescription {
  title: string;
  text: string;
}

/** Plain observable handle metadata (never contains a disposer or host object). */
export interface SandboxUiHandleSnapshot {
  id: string;
  kind: SandboxUiHandleKind;
  data: unknown;
}

/** Structured envelope carrying timer events and their results. */
export interface SandboxUiEnvelope {
  type: typeof SANDBOX_UI_MESSAGE_TYPE;
  channel: string;
  id: string;
  direction: "event" | "response";
  method: string;
  params?: unknown;
  ok?: boolean;
  result?: unknown;
  error?: { name: string; message: string };
}

/** Structured response returned by `SandboxUiServices.handleRequest`. */
export interface SandboxUiResponse {
  ok: boolean;
  result?: unknown;
  error?: { name: string; message: string };
}

/** Host-side sink for host-managed structured UI rendering or registration. */
export type SandboxUiRenderSink = (
  scopedId: string,
  kind: Exclude<SandboxUiHandleKind, "status-bar" | "timer">,
  description: SandboxUiDescription,
) => (() => void) | void;

/** Host-side callback forwarding transport (must accept plain data only). */
export type SandboxUiPostToGuest = (envelope: SandboxUiEnvelope) => void;

export interface SandboxUiServiceOptions {
  pluginId: string;
  /** Optional shared handle table; namespaces keep instances isolated. */
  table?: SandboxUiHandleTable;
  /** Unique channel token; forwarded envelopes are tagged with it. */
  channel?: string;
  /** Scoped status bar text sink. */
  setStatusBarItem?: (scopedId: string, text: string) => void;
  /** Scoped status bar removal sink. */
  removeStatusBarItem?: (scopedId: string) => void;
  /** Host-managed structured UI renderer (receives plain data only). */
  renderUi?: SandboxUiRenderSink;
  /** Transport used to forward `ui.timer.fire` events into the frame. */
  postToGuest?: SandboxUiPostToGuest;
  /** Default callback execution budget in milliseconds. */
  callbackTimeoutMs?: number;
  /** Isolated error observer for callback and disposer failures. */
  onError?: (error: Error, handleId: string) => void;
  /** Isolated timeout observer for forwarded callback executions. */
  onTimeout?: (handleId: string, fireId: string) => void;
}

export interface SandboxUiTimerOptions {
  /** Structured-cloneable payload passed to the guest callback on each tick. */
  payload?: unknown;
  /** Execution budget for one callback firing (default 1000ms). */
  timeoutMs?: number;
  onError?: (error: Error, handleId: string) => void;
  onTimeout?: (handleId: string, fireId: string) => void;
}

/** Narrow host-side services for one sandboxed plugin instance. */
export interface SandboxUiServices {
  readonly pluginId: string;
  readonly idPrefix: string;
  readonly channel: string;
  readonly handleTable: SandboxUiHandleTable;
  readonly capabilities: typeof SANDBOX_UI_METHOD_CAPABILITIES;
  readonly handleContract: typeof SANDBOX_UI_HANDLE_CONTRACT;
  setStatusBarText(id: string, text: string): string;
  removeStatusBarItem(id: string): boolean;
  showNotice(description: SandboxUiDescription, durationMs?: number): string;
  showPanel(id: string, description: SandboxUiDescription): string;
  removePanel(id: string): boolean;
  registerView(id: string, description: SandboxUiDescription): string;
  addSettingTab(id: string, description: SandboxUiDescription): string;
  registerInterval(id: string, intervalMs: number, options?: SandboxUiTimerOptions): string;
  notifyTimerResult(
    fireId: string,
    ok: boolean,
    error?: { name: string; message: string },
  ): boolean;
  releaseHandle(id: string): boolean;
  disposeAll(): number;
  handleRequest(method: string, params?: unknown): SandboxUiResponse;
  listHandles(): readonly SandboxUiHandleSnapshot[];
}

interface HandleRecord {
  id: string;
  kind: SandboxUiHandleKind;
  data: unknown;
  disposer: () => void;
}

interface PendingFire {
  handleId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface TimerHandleData {
  localId: string;
  intervalMs: number;
  payload: unknown;
  timeoutMs: number;
  onError?: (error: Error, handleId: string) => void;
  onTimeout?: (handleId: string, fireId: string) => void;
}

/** Minimal guest `geode` facade required by the UI API installer. */
export interface SandboxUiGuestBridge {
  call(method: string, params?: unknown): Promise<unknown>;
}

export interface SandboxUiGuestOptions {
  /** Channel token; incoming envelopes with another channel are ignored. */
  channel?: string;
  /** Default callback execution budget in milliseconds. */
  callbackTimeoutMs?: number;
  /** Isolated error observer for guest callback failures. */
  onError?: (error: Error, handleId: string) => void;
  /** Isolated timeout observer for guest callback executions. */
  onTimeout?: (handleId: string, fireId: string) => void;
  /** Response transport used by `handleMessage` to report timer results. */
  postResponse?: (envelope: SandboxUiEnvelope) => void;
}

/** Guest-side facade: all contributions are plain data or string handles. */
export interface SandboxUiApi {
  readonly capabilities: typeof SANDBOX_UI_METHOD_CAPABILITIES;
  readonly handleContract: typeof SANDBOX_UI_HANDLE_CONTRACT;
  readonly pendingTimerCount: number;
  addStatusBarItem(text?: string): Promise<string>;
  setStatusBarText(id: string, text: string): Promise<void>;
  removeStatusBarItem(id: string): Promise<void>;
  showNotice(message: string, durationMs?: number): Promise<void>;
  showPanel(id: string, description: SandboxUiDescription): Promise<void>;
  updatePanel(id: string, description: SandboxUiDescription): Promise<void>;
  removePanel(id: string): Promise<void>;
  registerView(type: string, description: SandboxUiDescription): Promise<string>;
  addSettingTab(id: string, description: SandboxUiDescription): Promise<string>;
  registerInterval(
    callback: (payload: unknown) => unknown,
    intervalMs: number,
    payload?: unknown,
  ): Promise<string>;
  unregisterInterval(id: string): Promise<void>;
  releaseHandle(id: string): Promise<void>;
  disposeAll(): Promise<void>;
  handleTimerFire(
    handleId: string,
    fireId: string,
    payload?: unknown,
  ): Promise<{ handleId: string; fireId: string; ok: boolean; error?: { name: string; message: string } }>;
  handleMessage(envelope: SandboxUiEnvelope): Promise<boolean>;
  createEl(...args: unknown[]): never;
  createDiv(...args: unknown[]): never;
  createSpan(...args: unknown[]): never;
  createFragment(...args: unknown[]): never;
  createSvg(...args: unknown[]): never;
  addRibbonIcon(...args: unknown[]): never;
  registerEditorSuggest(...args: unknown[]): never;
  registerMarkdownPostProcessor(...args: unknown[]): never;
}

/* ---------------- shared validation helpers ---------------- */

function ownMethod(method: string): method is SandboxUiMethod {
  return Object.hasOwn(SANDBOX_UI_METHOD_CAPABILITIES, method);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function assertCloneable(value: unknown, label: string): void {
  try {
    assertStructuredCloneable(value);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new SandboxUiProtocolError(
      "NON_CLONEABLE_PAYLOAD",
      `${label} must be structured-cloneable plain data: ${reason}`,
    );
  }
}

function assertText(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new SandboxUiProtocolError("INVALID_DESCRIPTION", `${label} must be a string`);
  }
  if (value.length > SANDBOX_UI_HANDLE_CONTRACT.maxTextLength) {
    throw new SandboxUiProtocolError("INVALID_DESCRIPTION", `${label} exceeds the length limit`);
  }
  assertCloneable(value, label);
  return value;
}

function assertDescription(value: unknown): SandboxUiDescription {
  const obj = asRecord(value);
  if (!obj) {
    throw new SandboxUiProtocolError("INVALID_DESCRIPTION", "UI description must be a plain object");
  }
  assertCloneable(obj, "UI description");
  const title = obj["title"] === undefined ? "" : assertText(obj["title"], "description.title");
  const text = assertText(obj["text"], "description.text");
  return { title, text };
}

function assertIntervalMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SandboxUiProtocolError("INVALID_DESCRIPTION", "intervalMs must be a finite number");
  }
  const { minIntervalMs, maxIntervalMs } = SANDBOX_UI_HANDLE_CONTRACT;
  if (value < minIntervalMs || value > maxIntervalMs) {
    throw new SandboxUiProtocolError(
      "INVALID_DESCRIPTION",
      `intervalMs must be between ${minIntervalMs} and ${maxIntervalMs}`,
    );
  }
  return value;
}

function assertDurationMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maxDurationMs) {
    throw new SandboxUiProtocolError("INVALID_DESCRIPTION", "durationMs must be a finite non-negative number");
  }
  return value;
}
const maxDurationMs = 600000;

function safeReport(report: (() => void) | undefined): void {
  if (!report) return;
  try {
    report();
  } catch {
    // Error isolation: an observer failure must never break teardown or dispatch.
  }
}

function asErrorInfo(err: unknown): { name: string; message: string } {
  return err instanceof Error
    ? { name: err.name || "Error", message: err.message }
    : { name: "Error", message: String(err) };
}

/* ---------------- namespace-scoped handle table ---------------- */

/**
 * Per-instance handle registry. Handle ids are prefixed with the plugin's
 * `sandboxIdPrefix` so two instances can share one table without collision or
 * cross-release. Disposers are invoked at most once and never block teardown.
 */
export class SandboxUiHandleTable {
  readonly pluginId: string;
  readonly idPrefix: string;

  private readonly handles: Map<string, HandleRecord>;
  private readonly onDisposerError?: (error: unknown, handleId: string) => void;

  constructor(
    pluginId: string,
    onDisposerError?: (error: unknown, handleId: string) => void,
    sharedHandles?: Map<string, HandleRecord>,
  ) {
    assertText(pluginId, "pluginId");
    if (pluginId.trim() === "" || pluginId.includes("..")) {
      throw new SandboxUiProtocolError("INVALID_HANDLE", "invalid pluginId namespace");
    }
    this.pluginId = pluginId;
    this.idPrefix = sandboxIdPrefix(pluginId);
    this.onDisposerError = onDisposerError;
    this.handles = sharedHandles ?? new Map<string, HandleRecord>();
  }

  /** Return a namespace-scoped view over the same underlying handle storage. */
  forNamespace(pluginId: string): SandboxUiHandleTable {
    return new SandboxUiHandleTable(pluginId, this.onDisposerError, this.handles);
  }

  /** Map a guest-local id into this instance's namespace. */
  scopeId(localId: string): string {
    if (typeof localId !== "string" || localId === "" || localId.trim() !== localId) {
      throw new SandboxUiProtocolError(
        "INVALID_HANDLE",
        "handle id must be a non-empty string without surrounding whitespace",
      );
    }
    if (/^sandbox:/i.test(localId) || localId.includes("..") || /[\u0000-\u001f]/.test(localId)) {
      throw new SandboxUiProtocolError(
        "INVALID_HANDLE",
        "handle id contains a reserved prefix or unsafe characters",
      );
    }
    return `${this.idPrefix}${localId}`;
  }

  /** Whether a fully scoped handle id belongs to this instance's namespace. */
  owns(handleId: string): boolean {
    return typeof handleId === "string" && handleId.startsWith(this.idPrefix);
  }

  register(
    localId: string,
    kind: SandboxUiHandleKind,
    disposer: () => void,
    data?: unknown,
  ): string {
    const id = this.scopeId(localId);
    if (this.handles.has(id)) {
      throw new SandboxUiProtocolError("INVALID_HANDLE", `handle "${localId}" is already registered`);
    }
    if (this.snapshot(this.idPrefix).length >= SANDBOX_UI_HANDLE_CONTRACT.maxHandlesPerInstance) {
      throw new SandboxUiProtocolError(
        "HANDLE_LIMIT",
        `handle limit of ${SANDBOX_UI_HANDLE_CONTRACT.maxHandlesPerInstance} reached`,
      );
    }
    assertCloneable(data ?? null, "handle data");
    this.handles.set(id, { id, kind, data: data ?? null, disposer });
    return id;
  }

  /** Update the observable data of an existing handle without leaking a new one. */
  update(handleId: string, data: unknown): boolean {
    if (!this.owns(handleId)) return false;
    const record = this.handles.get(handleId);
    if (!record) return false;
    assertCloneable(data ?? null, "handle data");
    record.data = data ?? null;
    return true;
  }

  get(handleId: string): SandboxUiHandleSnapshot | null {
    if (!this.owns(handleId)) return null;
    const record = this.handles.get(handleId);
    if (!record) return null;
    return { id: record.id, kind: record.kind, data: record.data };
  }

  has(handleId: string): boolean {
    return this.owns(handleId) && this.handles.has(handleId);
  }

  get size(): number {
    return this.handles.size;
  }

  private disposeRecord(record: HandleRecord): void {
    this.handles.delete(record.id);
    try {
      record.disposer();
    } catch (err) {
      safeReport(() => this.onDisposerError?.(err, record.id));
    }
  }

  /** Idempotent single-handle release; disposer errors are isolated. */
  release(handleId: string): boolean {
    if (!this.owns(handleId)) return false;
    const record = this.handles.get(handleId);
    if (!record) return false;
    this.disposeRecord(record);
    return true;
  }

  /** Release every handle, optionally restricted to one instance namespace. */
  releaseAll(namespace?: string): number {
    const records = this.snapshot(namespace)
      .map((entry) => this.handles.get(entry.id))
      .filter((record): record is HandleRecord => record !== undefined);
    for (const record of records) this.disposeRecord(record);
    return records.length;
  }

  /** Plain structured-cloneable snapshot, optionally restricted to a namespace. */
  snapshot(namespace?: string): SandboxUiHandleSnapshot[] {
    const out: SandboxUiHandleSnapshot[] = [];
    for (const record of this.handles.values()) {
      if (namespace !== undefined && !record.id.startsWith(namespace)) continue;
      out.push({ id: record.id, kind: record.kind, data: record.data });
    }
    return out;
  }
}

/* ---------------- host-side UI services ---------------- */

/** Create a namespaced, leak-free host-side UI service bundle for one instance. */
export function createSandboxUiServices(options: SandboxUiServiceOptions): SandboxUiServices {
  const table = options.table
    ? options.table.forNamespace(options.pluginId)
    : new SandboxUiHandleTable(options.pluginId, (err, id) => {
        safeReport(() => options.onError?.(err instanceof Error ? err : new Error(String(err)), id));
      });
  const channel = options.channel ?? `${table.idPrefix}ui`;
  const callbackTimeoutMs = options.callbackTimeoutMs ??
    SANDBOX_UI_HANDLE_CONTRACT.defaultCallbackTimeoutMs;
  const pendingFires = new Map<string, PendingFire>();
  const renderDisposers = new Map<string, (() => void) | void>();
  let fireSeq = 0;
  let noticeSeq = 0;

  const reportCallbackError = (error: Error, handleId: string, custom?: (e: Error, id: string) => void): void => {
    safeReport(() => (custom ?? options.onError)?.(error, handleId));
  };

  const clearPendingFire = (fireId: string): void => {
    const pending = pendingFires.get(fireId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingFires.delete(fireId);
  };

  const clearAllPendingFires = (): void => {
    for (const fireId of [...pendingFires.keys()]) clearPendingFire(fireId);
  };

  const release = (id: string): boolean => {
    // A fully scoped id from another instance's namespace is never ours.
    if (!table.owns(id) && /^sandbox:/i.test(id)) return false;
    const scoped = table.owns(id) ? id : table.scopeId(id);
    const released = table.release(scoped);
    if (released) {
      // A released timer must not leave a pending callback timeout behind.
      for (const [fireId, pending] of [...pendingFires.entries()]) {
        if (pending.handleId === scoped) clearPendingFire(fireId);
      }
    }
    return released;
  };

  const fireTimer = (handleId: string, data: TimerHandleData): void => {
    assertCloneable(data.payload, "timer payload");
    const fireId = `f:${++fireSeq}`;
    const timeoutMs = data.timeoutMs;
    const timer = setTimeout(() => {
      pendingFires.delete(fireId);
      const err = new SandboxUiTimeoutError("ui.timer.fire", timeoutMs);
      safeReport(() => data.onTimeout?.(handleId, fireId));
      reportCallbackError(err, handleId, data.onError);
    }, timeoutMs);
    pendingFires.set(fireId, { handleId, timer });
    const envelope: SandboxUiEnvelope = {
      type: SANDBOX_UI_MESSAGE_TYPE,
      channel,
      id: fireId,
      direction: "event",
      method: "ui.timer.fire",
      params: { handleId: data.localId, fireId, payload: data.payload },
    };
    try {
      assertCloneable(envelope, "timer envelope");
      options.postToGuest?.(envelope);
    } catch (err) {
      clearPendingFire(fireId);
      reportCallbackError(err instanceof Error ? err : new Error(String(err)), handleId, data.onError);
    }
  };

  const renderStructured = (
    id: string,
    kind: Exclude<SandboxUiHandleKind, "status-bar" | "timer">,
    description: SandboxUiDescription,
  ): string => {
    const scoped = table.scopeId(id);
    const existing = table.get(scoped);
    const descriptionCopy: SandboxUiDescription = { title: description.title, text: description.text };
    if (existing) {
      if (existing.kind !== kind) {
        throw new SandboxUiProtocolError("INVALID_HANDLE", `handle "${id}" has a different kind`);
      }
      if (!table.update(scoped, descriptionCopy)) {
        throw new SandboxUiProtocolError("INVALID_HANDLE", `handle "${id}" could not be updated`);
      }
      const previous = renderDisposers.get(scoped);
      try {
        renderDisposers.set(scoped, options.renderUi?.(scoped, kind, descriptionCopy));
      } catch (err) {
        table.update(scoped, existing.data);
        renderDisposers.set(scoped, previous);
        throw err;
      }
      previous?.();
      return scoped;
    }
    const registered = table.register(id, kind, () => {
      const disposer = renderDisposers.get(scoped);
      renderDisposers.delete(scoped);
      disposer?.();
    }, descriptionCopy);
    try {
      renderDisposers.set(scoped, options.renderUi?.(scoped, kind, descriptionCopy));
    } catch (err) {
      renderDisposers.delete(scoped);
      table.release(registered);
      throw err;
    }
    return registered;
  };

  const noticeTimers = new Set<ReturnType<typeof setTimeout>>();
  const showNotice = (description: SandboxUiDescription, durationMs?: number): string => {
    const { title, text } = assertDescription(description);
    const ms = assertDurationMs(durationMs);
    const scoped = renderStructured(`notice:${++noticeSeq}`, "notice", { title, text });
    if (ms !== undefined && ms > 0) {
      const timer = setTimeout(() => {
        noticeTimers.delete(timer);
        release(scoped);
      }, ms);
      noticeTimers.add(timer);
    }
    return scoped;
  };

  const setStatusBarText = (id: string, text: string): string => {
    const value = assertText(text, "status text");
    const scoped = table.scopeId(id);
    const existing = table.get(scoped);
    if (existing) {
      if (existing.kind !== "status-bar") {
        throw new SandboxUiProtocolError("INVALID_HANDLE", `handle "${id}" is not a status bar item`);
      }
      options.setStatusBarItem?.(scoped, value);
      table.update(scoped, { text: value });
      return scoped;
    }
    const registered = table.register(id, "status-bar", () => options.removeStatusBarItem?.(scoped), {
      text: value,
    });
    try {
      options.setStatusBarItem?.(scoped, value);
    } catch (err) {
      table.release(registered);
      throw err;
    }
    return registered;
  };

  const registerInterval = (
    id: string,
    intervalMs: number,
    timerOptions: SandboxUiTimerOptions = {},
  ): string => {
    const ms = assertIntervalMs(intervalMs);
    assertCloneable(timerOptions.payload ?? null, "timer payload");
    if (!options.postToGuest) {
      throw new SandboxUiProtocolError(
        "TRANSPORT_UNAVAILABLE",
        "timer callback forwarding requires a postToGuest transport",
      );
    }
    const timeoutMs = timerOptions.timeoutMs ?? callbackTimeoutMs;
    const data: TimerHandleData = {
      localId: id,
      intervalMs: ms,
      payload: timerOptions.payload ?? null,
      timeoutMs,
      onError: timerOptions.onError ?? options.onError,
      onTimeout: timerOptions.onTimeout ?? options.onTimeout,
    };
    const scoped = table.scopeId(id);
    if (table.has(scoped)) {
      throw new SandboxUiProtocolError("INVALID_HANDLE", `handle "${id}" is already registered`);
    }
    const interval = setInterval(() => {
      if (!table.has(scoped)) {
        clearInterval(interval);
        return;
      }
      fireTimer(scoped, data);
    }, ms);
    return table.register(id, "timer", () => {
      clearInterval(interval);
    }, {
      localId: data.localId,
      intervalMs: data.intervalMs,
      payload: data.payload,
      timeoutMs: data.timeoutMs,
    });
  };

  const notifyTimerResult = (
    fireId: string,
    ok: boolean,
    error?: { name: string; message: string },
  ): boolean => {
    const pending = pendingFires.get(fireId);
    if (!pending) return false;
    clearPendingFire(fireId);
    if (!ok) {
      const err = new Error(error?.message ?? "guest timer callback failed");
      err.name = error?.name ?? "Error";
      reportCallbackError(err, pending.handleId);
    }
    return true;
  };

  const services: SandboxUiServices = Object.freeze({
    pluginId: options.pluginId,
    idPrefix: table.idPrefix,
    channel,
    handleTable: table,
    capabilities: SANDBOX_UI_METHOD_CAPABILITIES,
    handleContract: SANDBOX_UI_HANDLE_CONTRACT,
    setStatusBarText,
    removeStatusBarItem: (id: string) => release(table.scopeId(id)),
    showNotice,
    showPanel: (id: string, description: SandboxUiDescription) =>
      renderStructured(id, "panel", assertDescription(description)),
    removePanel: (id: string) => release(table.scopeId(id)),
    registerView: (id: string, description: SandboxUiDescription) =>
      renderStructured(id, "view", assertDescription(description)),
    addSettingTab: (id: string, description: SandboxUiDescription) =>
      renderStructured(id, "setting-tab", assertDescription(description)),
    registerInterval,
    notifyTimerResult,
    releaseHandle: release,
    disposeAll: () => {
      for (const timer of noticeTimers) clearTimeout(timer);
      noticeTimers.clear();
      clearAllPendingFires();
      return table.releaseAll(table.idPrefix);
    },
    handleRequest: (method: string, params?: unknown): SandboxUiResponse => {
      if (!ownMethod(method)) {
        return {
          ok: false,
          error: asErrorInfo(
            new SandboxUiProtocolError("UNKNOWN_METHOD", `unknown sandbox UI method "${method}"`),
          ),
        };
      }
      try {
        assertCloneable(params ?? null, "request params");
        const obj = asRecord(params) ?? {};
        let result: unknown = null;
        if (method === "ui.statusBar.setText") {
          result = {
            id: obj["id"],
            handleId: setStatusBarText(assertText(obj["id"], "id"), assertText(obj["text"], "text")),
          };
        } else if (method === "ui.statusBar.remove") {
          services.removeStatusBarItem(assertText(obj["id"], "id"));
        } else if (method === "ui.notice.show") {
          const description = assertDescription(obj["description"] ?? obj);
          showNotice(description, assertDurationMs(obj["durationMs"]));
        } else if (method === "ui.panel.set") {
          result = {
            handleId: renderStructured(
              assertText(obj["id"], "id"),
              "panel",
              assertDescription(obj["description"] ?? obj),
            ),
          };
        } else if (method === "ui.panel.remove") {
          services.removePanel(assertText(obj["id"], "id"));
        } else if (method === "ui.view.register") {
          result = {
            handleId: services.registerView(
              assertText(obj["id"], "id"),
              assertDescription(obj["description"] ?? obj),
            ),
          };
        } else if (method === "ui.settingTab.register") {
          result = {
            handleId: services.addSettingTab(
              assertText(obj["id"], "id"),
              assertDescription(obj["description"] ?? obj),
            ),
          };
        } else if (method === "ui.timer.register") {
          result = {
            handleId: registerInterval(
              assertText(obj["id"], "id"),
              assertIntervalMs(obj["intervalMs"]),
              { payload: obj["payload"] },
            ),
          };
        } else if (method === "ui.timer.result") {
          const ok = obj["ok"] === true;
          notifyTimerResult(
            assertText(obj["fireId"], "fireId"),
            ok,
            asRecord(obj["error"]) as { name: string; message: string } | undefined,
          );
        } else if (method === "ui.releaseHandle") {
          release(assertText(obj["id"], "id"));
        } else if (method === "ui.disposeAll") {
          result = { released: services.disposeAll() };
        } else if (method === "ui.handles.list") {
          result = table.snapshot(table.idPrefix);
        }
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: asErrorInfo(err) };
      }
    },
    listHandles: () => table.snapshot(table.idPrefix),
  });
  return services;
}

/* ---------------- guest-side UI API facade ---------------- */

/** Install the structured-data-only UI API onto a frozen guest `geode` facade. */
export function installSandboxUiApi(
  geode: SandboxUiGuestBridge,
  options: SandboxUiGuestOptions = {},
): SandboxUiApi {
  const channel = options.channel ?? "ui-guest";
  const callbackTimeoutMs = options.callbackTimeoutMs ??
    SANDBOX_UI_HANDLE_CONTRACT.defaultCallbackTimeoutMs;
  const timers = new Map<string, (payload: unknown) => unknown>();
  let seq = 0;

  const call = async (method: SandboxUiMethod, params: unknown): Promise<unknown> => {
    assertCloneable(params ?? null, "guest UI request");
    const response = await geode.call(method, params ?? {});
    assertCloneable(response ?? null, "guest UI response");
    return response;
  };

  const rejectUnbridged = (name: string): never => {
    throw new SandboxUiProtocolError(
      "UNBRIDGED_DOM_API",
      `"${name}" constructs or requires live DOM/host objects and is not bridged across the iframe boundary`,
    );
  };

  const validateId = (id: string): string => {
    if (typeof id !== "string" || id === "" || id.trim() !== id || /[\u0000-\u001f]/.test(id)) {
      throw new SandboxUiProtocolError("INVALID_HANDLE", "handle id must be a plain non-empty string");
    }
    assertCloneable(id, "handle id");
    return id;
  };

  const registerTimer = async (
    callback: (payload: unknown) => unknown,
    intervalMs: number,
    payload?: unknown,
  ): Promise<string> => {
    if (typeof callback !== "function") {
      throw new SandboxUiProtocolError("INVALID_DESCRIPTION", "interval callback must be a function");
    }
    const id = `timer:${++seq}`;
    assertCloneable(payload ?? null, "timer payload");
    timers.set(id, callback);
    try {
      await call("ui.timer.register", { id, intervalMs, payload: payload ?? null });
    } catch (err) {
      timers.delete(id);
      throw err;
    }
    return id;
  };

  const handleTimerFire = async (
    handleId: string,
    fireId: string,
    payload?: unknown,
  ): Promise<{
    handleId: string;
    fireId: string;
    ok: boolean;
    error?: { name: string; message: string };
  }> => {
    const callback = timers.get(handleId);
    if (!callback) {
      return {
        handleId,
        fireId,
        ok: false,
        error: asErrorInfo(new SandboxUiProtocolError("INVALID_HANDLE", `unknown timer handle "${handleId}"`)),
      };
    }
    try {
      assertCloneable(payload ?? null, "timer callback payload");
    } catch (err) {
      return { handleId, fireId, ok: false, error: asErrorInfo(err) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        safeReport(() => options.onTimeout?.(handleId, fireId));
        reject(new SandboxUiTimeoutError("ui.timer.fire", callbackTimeoutMs));
      }, callbackTimeoutMs);
    });
    try {
      await Promise.race([Promise.resolve().then(() => callback(payload ?? null)), timedOut]);
      return { handleId, fireId, ok: true };
    } catch (err) {
      const error = asErrorInfo(err);
      safeReport(() =>
        options.onError?.(err instanceof Error ? err : new Error(error.message), handleId),
      );
      return { handleId, fireId, ok: false, error };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return Object.freeze({
    capabilities: SANDBOX_UI_METHOD_CAPABILITIES,
    handleContract: SANDBOX_UI_HANDLE_CONTRACT,
    get pendingTimerCount(): number {
      return timers.size;
    },
    addStatusBarItem: async (text = "") => {
      const id = `status:${++seq}`;
      await call("ui.statusBar.setText", { id, text: assertText(text, "status text") });
      return id;
    },
    setStatusBarText: async (id: string, text: string) => {
      await call("ui.statusBar.setText", {
        id: validateId(id),
        text: assertText(text, "status text"),
      });
    },
    removeStatusBarItem: async (id: string) => {
      timers.delete(id);
      await call("ui.releaseHandle", { id: validateId(id) });
    },
    showNotice: async (message: string, durationMs?: number) => {
      await call("ui.notice.show", {
        description: { text: assertDescription({ text: message }).text },
        durationMs: assertDurationMs(durationMs) ?? null,
      });
    },
    showPanel: async (id: string, description: SandboxUiDescription) => {
      await call("ui.panel.set", {
        id: validateId(id),
        description: assertDescription(description),
      });
    },
    updatePanel: async (id: string, description: SandboxUiDescription) => {
      await call("ui.panel.set", {
        id: validateId(id),
        description: assertDescription(description),
      });
    },
    removePanel: async (id: string) => {
      await call("ui.releaseHandle", { id: validateId(id) });
    },
    registerView: async (type: string, description: SandboxUiDescription) => {
      const id = validateId(type);
      await call("ui.view.register", { id, description: assertDescription(description) });
      return id;
    },
    addSettingTab: async (id: string, description: SandboxUiDescription) => {
      await call("ui.settingTab.register", {
        id: validateId(id),
        description: assertDescription(description),
      });
      return id;
    },
    registerInterval: registerTimer,
    unregisterInterval: async (id: string) => {
      timers.delete(validateId(id));
      await call("ui.releaseHandle", { id });
    },
    releaseHandle: async (id: string) => {
      timers.delete(validateId(id));
      await call("ui.releaseHandle", { id });
    },
    disposeAll: async () => {
      timers.clear();
      await call("ui.disposeAll", {});
    },
    handleTimerFire,
    handleMessage: async (envelope: SandboxUiEnvelope): Promise<boolean> => {
      if (
        !envelope || envelope.type !== SANDBOX_UI_MESSAGE_TYPE ||
        envelope.channel !== channel || envelope.direction !== "event" ||
        envelope.method !== "ui.timer.fire"
      ) {
        return false;
      }
      const params = asRecord(envelope.params);
      if (!params) return false;
      const handleId = String(params["handleId"] ?? "");
      const fireId = String(params["fireId"] ?? "");
      const outcome = await handleTimerFire(handleId, fireId, params["payload"]);
      options.postResponse?.({
        type: SANDBOX_UI_MESSAGE_TYPE,
        channel,
        id: fireId,
        direction: "response",
        method: "ui.timer.result",
        ok: outcome.ok,
        result: outcome.ok ? null : undefined,
        error: outcome.error,
      });
      return true;
    },
    createEl: (...args: unknown[]): never => rejectUnbridged(`createEl(${args.length})`),
    createDiv: (...args: unknown[]): never => rejectUnbridged(`createDiv(${args.length})`),
    createSpan: (...args: unknown[]): never => rejectUnbridged(`createSpan(${args.length})`),
    createFragment: (...args: unknown[]): never => rejectUnbridged(`createFragment(${args.length})`),
    createSvg: (...args: unknown[]): never => rejectUnbridged(`createSvg(${args.length})`),
    addRibbonIcon: (...args: unknown[]): never => rejectUnbridged(`addRibbonIcon(${args.length})`),
    registerEditorSuggest: (...args: unknown[]): never =>
      rejectUnbridged(`registerEditorSuggest(${args.length})`),
    registerMarkdownPostProcessor: (...args: unknown[]): never =>
      rejectUnbridged(`registerMarkdownPostProcessor(${args.length})`),
  });
}
