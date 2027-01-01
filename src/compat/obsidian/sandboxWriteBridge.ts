/**
 * Controlled single-file write bridge for sandboxed external plugins.
 *
 * Host side: `createSandboxWriteServices` exposes only narrow functions that
 * accept structured-clone strings and plain data records. Every result is
 * plain data (`{ ok: true }` or `{ ok: false, code, message }`), so host
 * exception objects, live `Vault` handles, `vault.adapter` and `app` never
 * cross the message boundary.
 *
 * Guest side: `installSandboxWriteApi` installs a frozen `vault` facade that
 * checks paths and cloneability before calling `geode.call`. Capability
 * enforcement stays on the host side (`vault.write` / `vault.read`), so a
 * missing declaration is denied before any backend call happens.
 *
 * The capability/service maps are listed explicitly so the host RPC table can
 * be extended without changing this module's behaviour.
 */
import type { BaseVersion, Vault, WriteOutcome } from "@core/vault";
import type { PluginPermission } from "@core/pluginPermissions";
import { createCapabilityGate } from "@core/pluginCapabilities";
import {
  assertDeleteAllowed,
  assertRenameAllowed,
  assertTextWriteAllowed,
  readOldText,
} from "./write-gate";

/** Guest RPC method names owned by the write bridge (disjoint from the core set). */
export type SandboxWriteMethod =
  | "vault.write.read"
  | "vault.write.baseline"
  | "vault.write.create"
  | "vault.write.modify"
  | "vault.write.rename"
  | "vault.write.delete"
  | "vault.write.createFolder";

/** Capability required for each write-bridge RPC method. */
export const SANDBOX_WRITE_METHOD_CAPABILITIES: Readonly<
  Record<SandboxWriteMethod, PluginPermission>
> = {
  "vault.write.read": "vault.read",
  "vault.write.baseline": "vault.read",
  "vault.write.create": "vault.write",
  "vault.write.modify": "vault.write",
  "vault.write.rename": "vault.write",
  "vault.write.delete": "vault.write",
  "vault.write.createFolder": "vault.write",
};

/** Stable error codes carried in structured write results. */
export type SandboxWriteErrorCode =
  | "INVALID_PATH"
  | "INVALID_PAYLOAD"
  | "CAPABILITY_DENIED"
  | "UNKNOWN_METHOD"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "CONFLICT"
  | "FORMAT_CONTRACT"
  | "IO_ERROR";

export interface SandboxWriteFailure {
  readonly ok: false;
  readonly code: SandboxWriteErrorCode;
  readonly message: string;
}

export type SandboxWriteAck = { readonly ok: true } | SandboxWriteFailure;

/** Plain baseline version: a subset of the host's `BaseVersion`. */
export interface SandboxBaseline {
  readonly mtimeMs?: number;
  readonly size?: number;
  readonly content?: string;
}

export type SandboxBaselineResult =
  | { readonly ok: true; readonly baseline: SandboxBaseline }
  | SandboxWriteFailure;

export type SandboxReadResult =
  | { readonly ok: true; readonly content: string }
  | SandboxWriteFailure;

export interface SandboxWriteReadParams {
  readonly path: string;
}
export interface SandboxWriteCreateParams {
  readonly path: string;
  readonly content: string;
}
export interface SandboxWriteModifyParams {
  readonly path: string;
  readonly content: string;
  readonly baseline?: SandboxBaseline;
}
export interface SandboxWriteRenameParams {
  readonly oldPath: string;
  readonly newPath: string;
}
export interface SandboxWriteDeleteParams {
  readonly path: string;
}
export interface SandboxWriteCreateFolderParams {
  readonly path: string;
}

/** Narrow host-side functions; no live object is ever accepted or returned. */
export interface SandboxWriteServices {
  readFile(path: string): Promise<SandboxReadResult>;
  getBaseline(path: string): Promise<SandboxBaselineResult>;
  createFile(params: SandboxWriteCreateParams): Promise<SandboxWriteAck>;
  modifyFile(params: SandboxWriteModifyParams): Promise<SandboxWriteAck>;
  renameFile(params: SandboxWriteRenameParams): Promise<SandboxWriteAck>;
  deleteFile(params: SandboxWriteDeleteParams): Promise<SandboxWriteAck>;
  createFolder(params: SandboxWriteCreateFolderParams): Promise<SandboxWriteAck>;
}

/** Explicit RPC method -> host service mapping for the host RPC dispatcher. */
export const SANDBOX_WRITE_SERVICE_MAP: Readonly<
  Record<SandboxWriteMethod, keyof SandboxWriteServices>
> = {
  "vault.write.read": "readFile",
  "vault.write.baseline": "getBaseline",
  "vault.write.create": "createFile",
  "vault.write.modify": "modifyFile",
  "vault.write.rename": "renameFile",
  "vault.write.delete": "deleteFile",
  "vault.write.createFolder": "createFolder",
};

/** Guest facade method -> RPC method mapping. */
export type SandboxWriteApiMethod =
  | "read"
  | "getBaseline"
  | "create"
  | "modify"
  | "rename"
  | "delete"
  | "createFolder";

export const SANDBOX_WRITE_API_METHOD_MAP: Readonly<
  Record<SandboxWriteApiMethod, SandboxWriteMethod>
> = {
  read: "vault.write.read",
  getBaseline: "vault.write.baseline",
  create: "vault.write.create",
  modify: "vault.write.modify",
  rename: "vault.write.rename",
  delete: "vault.write.delete",
  createFolder: "vault.write.createFolder",
};

/** Minimum host surface needed by the narrow service functions. */
export type SandboxWriteApp = {
  readonly vault: Pick<
    Vault,
    | "read"
    | "readCached"
    | "create"
    | "modify"
    | "writeFileChecked"
    | "rename"
    | "remove"
    | "createFolder"
    | "fileExists"
    | "folderExists"
    | "stat"
  >;
};

/** Minimal guest transport supplied by the iframe bootstrap. */
export interface SandboxWriteTransport {
  call(method: string, params?: unknown): Promise<unknown>;
  readonly vault?: unknown;
}

export interface SandboxVaultWriteApi {
  read(path: string): Promise<SandboxReadResult>;
  getBaseline(path: string): Promise<SandboxBaselineResult>;
  create(path: string, content: string): Promise<SandboxWriteAck>;
  modify(
    path: string,
    content: string,
    baseline?: SandboxBaseline,
  ): Promise<SandboxWriteAck>;
  rename(oldPath: string, newPath: string): Promise<SandboxWriteAck>;
  delete(path: string): Promise<SandboxWriteAck>;
  createFolder(path: string): Promise<SandboxWriteAck>;
  /** Reject all in-flight facade calls and block further ones. */
  dispose(): void;
}

function failure(code: SandboxWriteErrorCode, message: string): SandboxWriteFailure {
  return { ok: false, code, message };
}

/**
 * Vault dot-directories reserved for host configuration and trash. Sandboxed
 * plugins must never write, delete or rename into them: `.obsidian/plugins/`
 * holds host-executed community plugin scripts and `.obsidian/appearance.json`
 * injects theme CSS into the unsandboxed host.
 */
export const SANDBOX_RESERVED_DOT_DIRS = Object.freeze([".obsidian", ".trash"]);

/**
 * Normalize one path segment before reserved-name comparison: percent-decode
 * (fall back to the raw segment on malformed encoding), trim surrounding
 * whitespace, lowercase, and strip leading/trailing dots. The reserved list is
 * normalized the same way so both sides are compared on the same basis.
 */
function normalizeReservedSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  return decoded.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

/** Reserved dot-directories normalized to the same basis as path segments. */
const RESERVED_DOT_DIRS_NORMALIZED = SANDBOX_RESERVED_DOT_DIRS.map(normalizeReservedSegment);

/** Reject segments that normalize to a reserved host configuration directory. */
function isReservedDotDirPath(path: string): boolean {
  return path.split(/[\\/]/).some((segment) =>
    RESERVED_DOT_DIRS_NORMALIZED.includes(normalizeReservedSegment(segment)),
  );
}

/** Reject absolute paths, traversal, reserved dot-directories and control chars. */
function checkRelativePath(path: unknown): string | null {
  if (typeof path !== "string" || path === "" || path === "." || path === ".." ||
      path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path) ||
      path.split(/[\\/]/).includes("..") || /[\u0000-\u001f\u007f]/.test(path) ||
      isReservedDotDirPath(path)) {
    return null;
  }
  return path;
}

const PATH_MESSAGE = "path must be a relative path inside the vault";

/**
 * Reject functions, symbols, DOM nodes, live class instances and excessive
 * nesting before a payload reaches `postMessage`.
 */
function checkCloneable(value: unknown): boolean {
  const seen = new WeakSet<object>();
  const visit = (v: unknown, depth: number): boolean => {
    if (depth > 32) return false;
    if (v === null || v === undefined) return true;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean" || t === "bigint") return true;
    if (t !== "object") return false;
    const obj = v as object;
    if (seen.has(obj)) return true;
    seen.add(obj);
    if (typeof (obj as { nodeType?: unknown }).nodeType === "number") return false;
    const proto = Object.getPrototypeOf(obj);
    const plain = proto === Object.prototype || proto === null || proto === Array.prototype ||
      proto === Date.prototype || proto === RegExp.prototype || proto === Map.prototype ||
      proto === Set.prototype || obj instanceof ArrayBuffer || ArrayBuffer.isView(obj) ||
      (typeof Blob !== "undefined" && obj instanceof Blob);
    if (!plain) return false;
    if (obj instanceof Map) {
      for (const [key, entry] of obj) {
        if (!visit(key, depth + 1) || !visit(entry, depth + 1)) return false;
      }
      return true;
    }
    if (obj instanceof Set) {
      for (const entry of obj) if (!visit(entry, depth + 1)) return false;
      return true;
    }
    for (const key of Object.keys(obj)) {
      if (!visit((obj as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return true;
  };
  if (!visit(value, 0)) return false;
  if (typeof globalThis.structuredClone === "function") {
    try {
      globalThis.structuredClone(value);
    } catch {
      return false;
    }
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isBaseline(value: unknown): value is SandboxBaseline {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(["mtimeMs", "size", "content"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
    const field = value[key];
    if (key === "content") {
      if (field !== undefined && typeof field !== "string") return false;
    } else if (field !== undefined && (typeof field !== "number" || !Number.isFinite(field))) {
      return false;
    }
  }
  return true;
}

/** Convert any host failure into a plain message/code pair without its stack. */
function toFailure(err: unknown, fallback: SandboxWriteErrorCode): SandboxWriteFailure {
  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  if (name === "FormatContractViolation") return failure("FORMAT_CONTRACT", message);
  if (name === "CapabilityDeniedError") return failure("CAPABILITY_DENIED", message);
  if (name === "SandboxProtocolError") return failure("INVALID_PAYLOAD", message);
  return failure(fallback, message);
}

/**
 * Build the host-side narrow write services over an existing application
 * handle. Format-contract checks reuse the same assertions as the in-process
 * Obsidian compatibility layer; path guards run before every vault call.
 */
export function createSandboxWriteServices(app: SandboxWriteApp): SandboxWriteServices {
  const vault = app.vault;

  async function captureBaseline(path: string): Promise<SandboxBaselineResult> {
    const safe = checkRelativePath(path);
    if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
    try {
      if (!vault.fileExists(safe)) return failure("NOT_FOUND", `file not found: ${safe}`);
      const stat = typeof vault.stat === "function" ? await vault.stat(safe) : null;
      const content = await vault.read(safe);
      const baseline: SandboxBaseline = {
        content,
        ...(stat === null ? {} : { mtimeMs: stat.mtimeMs, size: stat.size }),
      };
      return { ok: true, baseline };
    } catch (err) {
      return toFailure(err, "IO_ERROR");
    }
  }

  return {
    readFile: async (path) => {
      const safe = checkRelativePath(path);
      if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      try {
        if (!vault.fileExists(safe)) return failure("NOT_FOUND", `file not found: ${safe}`);
        return { ok: true, content: await vault.read(safe) };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },

    getBaseline: captureBaseline,

    createFile: async (params) => {
      const safe = checkRelativePath(params?.path);
      if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      if (typeof params.content !== "string") {
        return failure("INVALID_PAYLOAD", "content must be a string");
      }
      try {
        if (vault.fileExists(safe)) {
          return failure("CONFLICT", `file already exists: ${safe}`);
        }
        assertTextWriteAllowed(safe, params.content);
        await vault.create(safe, params.content);
        return { ok: true };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },

    modifyFile: async (params) => {
      const safe = checkRelativePath(params?.path);
      if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      if (typeof params.content !== "string") {
        return failure("INVALID_PAYLOAD", "content must be a string");
      }
      if (params.baseline !== undefined && !isBaseline(params.baseline)) {
        return failure("INVALID_PAYLOAD", "baseline must be plain version data");
      }
      try {
        const old = await readOldText(vault, safe);
        if (!old.existed) return failure("NOT_FOUND", `file not found: ${safe}`);
        const baseline = params.baseline;
        if (baseline?.content !== undefined && baseline.content !== old.content) {
          return failure("CONFLICT", `baseline does not match current content: ${safe}`);
        }
        assertTextWriteAllowed(safe, params.content, old.content, old.existed);
        if (baseline !== undefined) {
          const expected: BaseVersion = { ...baseline };
          const outcome: WriteOutcome = await vault.writeFileChecked(safe, params.content, expected);
          if (outcome.status === "conflict") {
            return failure("CONFLICT", `baseline version check failed: ${safe}`);
          }
        } else {
          await vault.modify(safe, params.content);
        }
        return { ok: true };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },

    renameFile: async (params) => {
      const oldSafe = checkRelativePath(params?.oldPath);
      const newSafe = checkRelativePath(params?.newPath);
      if (oldSafe === null || newSafe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      try {
        if (!vault.fileExists(oldSafe) && !vault.folderExists?.(oldSafe)) {
          return failure("NOT_FOUND", `path not found: ${oldSafe}`);
        }
        if (vault.fileExists(newSafe) || vault.folderExists?.(newSafe)) {
          return failure("ALREADY_EXISTS", `target already exists: ${newSafe}`);
        }
        assertRenameAllowed(oldSafe, newSafe);
        await vault.rename(oldSafe, newSafe);
        return { ok: true };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },

    deleteFile: async (params) => {
      const safe = checkRelativePath(params?.path);
      if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      try {
        if (!vault.fileExists(safe) && !vault.folderExists?.(safe)) {
          return failure("NOT_FOUND", `path not found: ${safe}`);
        }
        assertDeleteAllowed(safe);
        await vault.remove(safe);
        return { ok: true };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },

    createFolder: async (params) => {
      const safe = checkRelativePath(params?.path);
      if (safe === null) return failure("INVALID_PATH", PATH_MESSAGE);
      try {
        await vault.createFolder(safe);
        return { ok: true };
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },
  };
}

interface WriteParamsByMethod {
  "vault.write.read": string;
  "vault.write.baseline": string;
  "vault.write.create": SandboxWriteCreateParams;
  "vault.write.modify": SandboxWriteModifyParams;
  "vault.write.rename": SandboxWriteRenameParams;
  "vault.write.delete": SandboxWriteDeleteParams;
  "vault.write.createFolder": SandboxWriteCreateFolderParams;
}

/** Validate a guest RPC request against its method signature. */
function parseWriteParams<M extends SandboxWriteMethod>(
  method: M,
  params: unknown,
): { ok: true; params: WriteParamsByMethod[M] } | SandboxWriteFailure {
  // Classify traversal before cloneability so an unsafe path is never masked
  // by an unrelated non-cloneable field.
  const rawPaths: unknown[] = method === "vault.write.read" || method === "vault.write.baseline"
    ? [typeof params === "string" ? params : isPlainRecord(params) ? params["path"] : undefined]
    : isPlainRecord(params)
      ? method === "vault.write.rename"
        ? [params["oldPath"], params["newPath"]]
        : [params["path"]]
      : [];
  if (rawPaths.some((path) => checkRelativePath(path) === null)) {
    return failure("INVALID_PATH", PATH_MESSAGE);
  }
  if (!checkCloneable(params)) {
    return failure("INVALID_PAYLOAD", "payload is not structured-cloneable");
  }
  if (method === "vault.write.read" || method === "vault.write.baseline") {
    const path = typeof params === "string" ? params : isPlainRecord(params) ? params["path"] : undefined;
    if (checkRelativePath(path) === null) return failure("INVALID_PATH", PATH_MESSAGE);
    return { ok: true, params: path as unknown as WriteParamsByMethod[M] };
  }
  if (!isPlainRecord(params)) {
    return failure("INVALID_PAYLOAD", "write request must be a plain data object");
  }
  if (method === "vault.write.createFolder" || method === "vault.write.delete") {
    if (checkRelativePath(params["path"]) === null) return failure("INVALID_PATH", PATH_MESSAGE);
    return { ok: true, params: params as unknown as WriteParamsByMethod[M] };
  }
  if (method === "vault.write.rename") {
    if (checkRelativePath(params["oldPath"]) === null ||
        checkRelativePath(params["newPath"]) === null) {
      return failure("INVALID_PATH", PATH_MESSAGE);
    }
    return { ok: true, params: params as unknown as WriteParamsByMethod[M] };
  }
  if (checkRelativePath(params["path"]) === null || typeof params["content"] !== "string") {
    return failure("INVALID_PAYLOAD", "create/modify require a relative path and string content");
  }
  if (params["baseline"] !== undefined && !isBaseline(params["baseline"])) {
    return failure("INVALID_PAYLOAD", "baseline must be plain version data");
  }
  return { ok: true, params: params as unknown as WriteParamsByMethod[M] };
}

export interface SandboxWriteDispatcher {
  /** Handle one guest write RPC using the host capability gate and services. */
  handle(method: string, params?: unknown): Promise<unknown>;
  readonly effective: ReadonlySet<PluginPermission>;
}

/**
 * Host-side method dispatcher. Capability checks go through the same gate as
 * `SandboxHost`, so an undeclared `vault.write` / `vault.read` is rejected
 * with `CapabilityDeniedError` before any service function runs.
 */
export function createSandboxWriteDispatcher(options: {
  pluginId: string;
  declaredPermissions: readonly PluginPermission[] | undefined;
  /** #403: lazily-read user revocations (runtime downgrade); none when omitted. */
  getRevokedPermissions?: () => readonly PluginPermission[];
  services: SandboxWriteServices;
  onDenied?: (err: Error) => void;
}): SandboxWriteDispatcher {
  const gate = createCapabilityGate(
    {
      id: options.pluginId,
      source: "external",
      permissions: options.declaredPermissions ?? [],
      revoked: () => options.getRevokedPermissions?.() ?? [],
    },
    (err) => options.onDenied?.(err),
  );
  return {
    get effective() {
      return gate.effective;
    },
    async handle(method, params) {
      if (!Object.hasOwn(SANDBOX_WRITE_METHOD_CAPABILITIES, method)) {
        return failure("UNKNOWN_METHOD", `unknown sandbox write method "${method}"`);
      }
      const typedMethod = method as SandboxWriteMethod;
      try {
        // Host capability gate — throws CapabilityDeniedError without side effects.
        gate.check(SANDBOX_WRITE_METHOD_CAPABILITIES[typedMethod]);
      } catch (err) {
        return toFailure(err, "CAPABILITY_DENIED");
      }
      const parsed = parseWriteParams(typedMethod, params);
      if (!parsed.ok) return parsed;
      const services = options.services;
      try {
        switch (typedMethod) {
          case "vault.write.read":
            return await services.readFile(parsed.params as string);
          case "vault.write.baseline":
            return await services.getBaseline(parsed.params as string);
          case "vault.write.create":
            return await services.createFile(parsed.params as SandboxWriteCreateParams);
          case "vault.write.modify":
            return await services.modifyFile(parsed.params as SandboxWriteModifyParams);
          case "vault.write.rename":
            return await services.renameFile(parsed.params as SandboxWriteRenameParams);
          case "vault.write.delete":
            return await services.deleteFile(parsed.params as SandboxWriteDeleteParams);
          case "vault.write.createFolder":
            return await services.createFolder(parsed.params as SandboxWriteCreateFolderParams);
        }
      } catch (err) {
        return toFailure(err, "IO_ERROR");
      }
    },
  };
}

/**
 * Install the frozen guest-side `vault` write facade over a `geode.call`
 * transport. Invalid paths and non-cloneable payloads are rejected locally
 * before any request is sent; all other decisions are made by the host gate.
 */
export function installSandboxWriteApi(geode: SandboxWriteTransport): SandboxVaultWriteApi {
  let disposed = false;
  const pending = new Set<{ reject: (err: Error) => void }>();

  function request<T>(method: SandboxWriteMethod, params: unknown): Promise<T> {
    if (disposed) {
      return Promise.reject(new Error("sandbox write api disposed"));
    }
    const entry = { reject: (_err: Error): void => undefined };
    return new Promise<T>((resolve, reject) => {
      entry.reject = reject;
      pending.add(entry);
      Promise.resolve()
        .then(() => geode.call(method, params))
        .then((result) => {
          pending.delete(entry);
          if (!disposed) resolve(result as T);
        }, (err) => {
          pending.delete(entry);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  function validatePaths(paths: unknown[]): SandboxWriteFailure | null {
    for (const path of paths) {
      if (checkRelativePath(path) === null) return failure("INVALID_PATH", PATH_MESSAGE);
    }
    return null;
  }

  function validateCloneable(params: unknown): SandboxWriteFailure | null {
    return checkCloneable(params)
      ? null
      : failure("INVALID_PAYLOAD", "payload is not structured-cloneable");
  }

  const api = Object.freeze<SandboxVaultWriteApi>({
    read: (path) => {
      const bad = validatePaths([path]) ?? validateCloneable({ path });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.read, { path });
    },
    getBaseline: (path) => {
      const bad = validatePaths([path]) ?? validateCloneable({ path });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.getBaseline, { path });
    },
    create: (path, content) => {
      const bad = validatePaths([path]) ??
        (typeof content === "string" ? null : failure("INVALID_PAYLOAD", "content must be a string")) ??
        validateCloneable({ path, content });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.create, { path, content });
    },
    modify: (path, content, baseline) => {
      const bad = validatePaths([path]) ??
        (typeof content === "string" ? null : failure("INVALID_PAYLOAD", "content must be a string")) ??
        (baseline !== undefined && !isBaseline(baseline)
          ? failure("INVALID_PAYLOAD", "baseline must be plain version data")
          : null) ??
        validateCloneable({ path, content, baseline });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.modify, { path, content, baseline });
    },
    rename: (oldPath, newPath) => {
      const bad = validatePaths([oldPath, newPath]) ??
        validateCloneable({ oldPath, newPath });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.rename, { oldPath, newPath });
    },
    delete: (path) => {
      const bad = validatePaths([path]) ?? validateCloneable({ path });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.delete, { path });
    },
    createFolder: (path) => {
      const bad = validatePaths([path]) ?? validateCloneable({ path });
      if (bad) return Promise.resolve(bad);
      return request(SANDBOX_WRITE_API_METHOD_MAP.createFolder, { path });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const entry of pending) {
        entry.reject(new Error("sandbox write api disposed"));
      }
      pending.clear();
    },
  });

  // Frozen geode facades (as created by the sandbox bootstrap) keep returning
  // the facade directly; extensible transports also receive `geode.vault`.
  if (Object.isExtensible(geode) && !Object.hasOwn(geode, "vault")) {
    Object.defineProperty(geode, "vault", {
      value: api,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return api;
}
