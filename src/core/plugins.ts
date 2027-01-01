import type { Command } from "./types";
import { EventBus, EventMap, EventName } from "./events";
import { CommandRegistry } from "./commands";
import { DocumentManager } from "./documents";
import { MetadataIndex } from "./metadata";
import { Store } from "./store";
import { isTauri, Vault } from "./vault";
import { Workspace } from "./workspace";
import {
  isRevocablePermission,
  normalizeRevokedPermissions,
  parsePluginPermissions,
  PLUGIN_PERMISSIONS,
  type PluginPermission,
  type RevocablePluginPermission,
} from "./pluginPermissions";
import { pluginSafeMode } from "./pluginSafeMode";
import { sha256Hex } from "./hash";
import { ServiceRegistry, type ServiceName } from "./pluginServices";
import {
  CapabilityDeniedError,
  createCapabilityGate,
  deriveEffectivePermissions,
  type CapabilityGate,
} from "./pluginCapabilities";
import {
  getConsentRecord,
  rememberConsentRecord,
  setConsentRevokedPermissions,
} from "./pluginConsent";
import { recordPluginDenial } from "./pluginDenialLog";
import {
  httpRequest,
  type HttpResponseData,
  type HttpRequestParams,
} from "./net";
import {
  assertStructuredCloneable,
  isAllowedSandboxEvent,
  SandboxHost,
  SandboxProtocolError,
  sandboxIdPrefix,
  type SandboxCoreServices,
} from "./pluginSandbox";

/** Rejection reasons that indicate a real protocol issue, not unrelated traffic. */
const SANDBOX_OBSERVABLE_REJECTIONS: ReadonlySet<string> = new Set([
  "origin",
  "payload",
  "direction",
  "event-payload",
]);

/**
 * Geode plugin API — the extensibility surface, modelled on Obsidian's.
 * A plugin receives an AppHandle in onload() and may:
 *   - register commands (appear in palette + hotkeys)
 *   - subscribe to vault/workspace events
 *   - read & modify notes through the vault
 *   - contribute status-bar items
 * Built-in plugins are compiled in; the same interface is exposed on
 * `window.geode` so external scripts can register plugins at runtime.
 */
export interface AppHandle {
  vault: Vault;
  metadata: MetadataIndex;
  workspace: Workspace;
  commands: CommandRegistry;
  events: EventBus;
  /** shared document model (R4) — open files, dirty state, the active editor view */
  documents: DocumentManager;
  /**
   * ADR-0007: typed core-service lookup over the same singletons above. The
   * manager always attaches a registry to the handle it hands plugins; the
   * field is optional so pre-existing object literals keep satisfying this
   * type. New plugins may prefer `app.services?.get("vault")`; the legacy
   * direct members stay fully valid.
   */
  services?: ServiceRegistry;
  /**
   * ADR-0008: gated network facade delegating to core `httpRequest`. The seam
   * enforces the `network` capability for external plugins; built-in and
   * Obsidian-compat plugins bypass the check. The field is optional so existing
   * object literals keep satisfying this type.
   */
  requestUrl?: (params: HttpRequestParams) => Promise<HttpResponseData>;
  /**
   * #403: gated clipboard facade delegating to `navigator.clipboard`, mirroring
   * `requestUrl`. External plugins must declare the `clipboard` capability; a
   * user revocation is refused at call time and recorded in the denial log.
   * Legacy sources pass through. Optional so existing object literals keep
   * satisfying this type; the manager always attaches it.
   */
  clipboard?: {
    writeText(text: string): Promise<void>;
  };
  ui: {
    /** set (or update) a status bar item; returns a disposer */
    setStatusBarItem(id: string, text: string): void;
    removeStatusBarItem(id: string): void;
  };
}

export interface GeodePlugin {
  id: string;
  /** Display name. A thunk (R10) resolves through the i18n layer at render time —
   *  use `getPluginName(p)` to read it. Plain strings stay valid (compat manifests
   *  and external plugins register strings). */
  name: string | (() => string);
  /** Display description; same string-or-thunk contract as `name` —
   *  use `getPluginDescription(p)` to read it. */
  description?: string | (() => string);
  version?: string;
  /**
   * ADR-0008: capabilities the plugin declares it needs. The capability seam
   * enforces the declared-only policy for `external` plugins at the sanctioned
   * AppHandle surface; `builtin` / `obsidian` sources keep the legacy
   * unrestricted surface. Parsed from the manifest / registered object via
   * `parsePluginPermissions`.
   */
  permissions?: PluginPermission[];
  /**
   * ADR-0007: core services this plugin requires before `onload` runs.
   * Optional. The manager checks each declared service against the registry;
   * a missing one keeps the plugin disabled and records a `PluginIssue`.
   * Omitting this field keeps the legacy implicit-dependency behavior — the
   * plugin receives the full `AppHandle` exactly as before.
   */
  inject?: readonly ServiceName[];
  onload(app: AppHandle): void | Promise<void>;
  onunload?(): void;
  /** called only when the user explicitly enables the plugin (settings toggle), after onload */
  onUserEnable?(): void;
}

/**
 * Where a plugin came from: compiled in, loaded from `<vault>/.geode/plugins/*.js`,
 * or an Obsidian community plugin from `<vault>/.obsidian/plugins/` (compat layer).
 */
export type PluginSource = "builtin" | "external" | "obsidian";

/** Issue #71: a plugin whose last onload failed. The settings banner renders
 *  these even when the disable warning preference is muted. */
export interface PluginIssue {
  plugin: GeodePlugin;
  source: PluginSource;
  message: string;
}

/** Per-record registration options (R4). */
export interface RegisterOptions {
  /** Initial enabled state, overriding the localStorage enabled-set. */
  enabled?: boolean;
  /** Skip writing the global enabled flag during initial registration. */
  persist?: boolean;
  /** Enabled state is owned by the profile store, not global localStorage. */
  profileManaged?: boolean;
  /**
   * External persistence for the enabled flag (e.g. community-plugins.json).
   * When given, localStorage persistence is skipped for this record.
   */
  persistEnabled?: (enabled: boolean) => void;
  /**
   * Isolated iframe descriptor for external files that opt into `sandbox: true`.
   * The host instance exists only while the record is enabled, and is disposed
   * on disable, uninstall, unregister or reload.
   */
  sandbox?: { file: SandboxExternalFile };
  /**
   * R166: on-disk folder name under `.obsidian/plugins/` for community plugins.
   * The manifest id can legitimately differ from the folder name (the loader
   * warns when it does), so uninstall MUST delete this dir, not the id.
   */
  installDir?: string;
  /**
   * #403: content-pinned trust / consent identity (`name@hash`) whose consent
   * record carries this plugin's permission overrides (`revokedPermissions`).
   * External records without one fall back to a stable `plugin:<id>` record.
   */
  consentId?: string;
}

/** A sidebar panel contributed by a plugin (compat registerView); App shell hosts it. */
export interface SidebarPanelContribution {
  /** unique, e.g. "obsidian:view:recent-files" */
  id: string;
  side: "left" | "right";
  title: string;
  /**
   * Raw <svg> markup for the selector button. Rebuilt through the strict
   * allowlist in `@core/iconSvg` before dangerouslySetInnerHTML, so event
   * handlers, href, foreignObject and style never reach the DOM.
   */
  iconSvg?: string;
  /** panel body, owned by the contributor */
  el: HTMLElement;
}

/** A plugin settings UI section (compat PluginSettingTab); SettingsModal hosts it. */
export interface PluginSettingsSection {
  id: string;
  pluginId: string;
  name: string;
  mount(container: HTMLElement): void;
  unmount(): void;
}

/** R130: a plain-data context-menu item contributed by a plugin's file-menu handler. Core knows
 *  no compat Menu — compat maps its Menu items down to this shape before they cross into core, so
 *  the feature that renders the menu (Explorer) never imports compat. */
export interface MenuContribution {
  title: string;
  /** lucide icon name (resolved by the rendering feature's <Icon>) */
  icon?: string;
  /** grouping hint; v1 preserves insertion order (full Obsidian section ordering deferred) */
  section?: string;
  disabled?: boolean;
  /** danger styling */
  warning?: boolean;
  checked?: boolean;
  /** runs AFTER the host menu closes */
  onClick: () => void;
}

/** R130: context handed to the file-menu provider when a file/folder context menu opens. */
export interface FileMenuContext {
  path: string;
  isFolder: boolean;
  /** e.g. "file-explorer-context-menu" (Obsidian's `source` arg) */
  source: string;
}

/** R139: context for the MULTI-file menu (right-click on a multi-selection → Obsidian's files-menu). */
export interface FilesMenuContext {
  paths: string[];
  /** e.g. "file-explorer-context-menu" */
  source: string;
}

/** External file handed to the isolated iframe host. */
export interface SandboxExternalFile {
  name: string;
  content: string;
  permissions?: unknown;
  /** Manifest id used for capability diagnostics; falls back to `name`. */
  id?: string;
  sandbox?: unknown;
}

/** Optional leading JSON manifest comment in an external `.js` file. */
export interface ExternalPluginManifest {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  version?: unknown;
  permissions?: unknown;
  sandbox?: unknown;
  [key: string]: unknown;
}

const LEADING_COMMENT =
  /^\s*(?:#![^\n]*\n\s*)?(?:\/\/[^\n]*\n\s*)*\/\*([\s\S]*?)\*\//;

/**
 * Read a leading JSON manifest comment without evaluating the file in the
 * host realm. Accepts an optional `adkm-plugin-manifest` tag line before the
 * JSON object. Plain scripts without such a comment return `null`.
 */
export function parseExternalPluginManifest(content: string): ExternalPluginManifest | null {
  if (typeof content !== "string") return null;
  const match = LEADING_COMMENT.exec(content);
  if (!match) return null;
  let body = match[1].trim();
  const newline = body.indexOf("\n");
  if (newline > 0) {
    const firstLine = body.slice(0, newline).trim();
    if (/^adkm-plugin-manifest\b/i.test(firstLine) && !firstLine.includes("{")) {
      body = body.slice(newline + 1).trim();
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as ExternalPluginManifest;
}

/** Only a strict boolean `true` opts an external file into isolated execution. */
export function isSandboxManifest(manifest: unknown): manifest is ExternalPluginManifest {
  return (
    manifest !== null &&
    typeof manifest === "object" &&
    (manifest as ExternalPluginManifest).sandbox === true
  );
}

interface SandboxRecord {
  file: SandboxExternalFile;
  host?: SandboxHost;
}

interface PluginRecord {
  plugin: GeodePlugin;
  enabled: boolean;
  readonly source: PluginSource;
  options?: RegisterOptions;
  /** disposers collected while the plugin was active */
  disposers: Array<() => void>;
  /** R258: the last onload() failure message, surfaced by the compat loader's
   *  report (otherwise the real reason only reaches the console). Cleared on a
   *  successful enable so a retry doesn't show a stale error. */
  lastError?: string;
  /** ADR-0008: static declaration-level note from the permissions parser
   *  (malformed shape / unknown entry). Kept separate from `lastError` so a
   *  later runtime capability denial does not overwrite the validation note. */
  permissionNote?: string;
  /** ADR-0008: normalized permissions handed to the capability gate. Set when
   *  an external declaration cannot be written back (frozen / read-only), so
   *  the gate falls back to undeclared instead of trusting the raw property. */
  normalizedPermissions?: readonly PluginPermission[];
  /** External record loaded with an empty permissions declaration: allowed to
   *  load with an empty effective set, with an explicit load-time notice. */
  undeclaredPermissions?: boolean;
  /** Lifecycle latch: the in-flight `onload` attempt. A second `enable()` while
   *  a load is pending joins this promise instead of running onload again. */
  loading?: Promise<void>;
  /** `disable()` arrived while `onload` was still pending. The load's tail then
   *  finishes the teardown instead of publishing the plugin as enabled. */
  cancelRequested?: boolean;
  /** Isolated iframe host descriptor, present only for `sandbox: true` files. */
  sandbox?: SandboxRecord;
  /** Active isolated host attached by a compat loader; drives the `sandboxed` derivation. */
  sandboxHost?: SandboxHost;
  /** #403: consent-record identity that stores this external plugin's permission overrides. */
  consentId?: string;
}

/** Options forwarded from a bridge composer to `SandboxHost`. */
export type SandboxHostBridgeOptions = Pick<
  ConstructorParameters<typeof SandboxHost>[0],
  | "mount"
  | "messageWindow"
  | "onDenied"
  | "onRejected"
  | "methodCapabilities"
  | "uiMessageType"
  | "uiMessageHandler"
  | "disposeHooks"
  | "guestBridgeBootstrap"
  | "channel"
  | "getRevokedPermissions"
> & {
  services?: Partial<SandboxCoreServices>;
  /** Optional hook invoked once the isolated host is constructed. */
  attachHost?: (host: SandboxHost) => void;
};

/** Structural validation for plugin objects coming from user scripts. */
function isGeodePlugin(value: unknown): value is GeodePlugin {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const nameOk =
    typeof v["name"] === "function" ||
    (typeof v["name"] === "string" && v["name"].length > 0);
  const descriptionOk =
    v["description"] === undefined ||
    typeof v["description"] === "string" ||
    typeof v["description"] === "function";
  return (
    typeof v["id"] === "string" &&
    v["id"].length > 0 &&
    nameOk &&
    descriptionOk &&
    typeof v["onload"] === "function"
  );
}

/**
 * Strip any inbound `sandbox` flag from a plugin object. Execution location is
 * decided solely by the manager's own `PluginRecord.sandbox` descriptor, never
 * by a field supplied by a user script or a compatibility wrapper.
 */
function stripInboundSandboxFlag(plugin: GeodePlugin): GeodePlugin {
  if (!Object.hasOwn(plugin, "sandbox")) return plugin;
  try {
    if (delete (plugin as { sandbox?: unknown }).sandbox) return plugin;
  } catch {
    /* fall through to a prototype-preserving copy */
  }
  const clean = Object.create(Object.getPrototypeOf(plugin)) as GeodePlugin;
  for (const key of Reflect.ownKeys(plugin)) {
    if (key === "sandbox") continue;
    const descriptor = Object.getOwnPropertyDescriptor(plugin, key);
    if (descriptor) Object.defineProperty(clean, key, descriptor);
  }
  return clean;
}

/** Resolve a plugin's display name (R10: names may be locale-aware thunks). */
export function getPluginName(p: GeodePlugin): string {
  return typeof p.name === "function" ? p.name() : p.name;
}

/** Resolve a plugin's display description (R10: may be a locale-aware thunk). */
export function getPluginDescription(p: GeodePlugin): string | undefined {
  return typeof p.description === "function" ? p.description() : p.description;
}

/**
 * ADR-0008: vault write-family methods routed through the `vault.write` seam.
 * Read methods (`read`, `readFresh`, `readBinary`, `readCached`, `stat` and
 * the list/query surface) are deferred to a later slice (ADR-0008 后续演进).
 */
const VAULT_WRITE_METHODS = new Set<string>([
  "modify",
  "writeFileChecked",
  "create",
  "createBinary",
  "modifyBinary",
  "createFolder",
  "rename",
  "remove",
  "trash",
  "restoreFromTrash",
]);

/**
 * Wrap the vault handed to an external plugin so every write-family method
 * goes through the `vault.write` capability gate. Reads and every other
 * member pass through unchanged.
 */
function wrapVaultWithCapabilityGate(vault: Vault, gate: CapabilityGate): Vault {
  return new Proxy(vault, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      // The gate fires when the method is CALLED, not when the property is
      // read: a denied call produces no backend side effect and surfaces as a
      // rejected promise, matching the other handle facades.
      if (typeof prop === "string" && VAULT_WRITE_METHODS.has(prop) && typeof value === "function") {
        return async (...args: unknown[]) => {
          gate.check("vault.write");
          return Reflect.apply(value, target, args);
        };
      }
      return value;
    },
  });
}

const ENABLED_KEY = "geode.plugins.enabled.v1";

/** #403: consent-record identity for external plugins registered without a
 *  content-pinned `name@hash` identity (e.g. direct registrations). */
function pluginConsentFallbackId(pluginId: string): string {
  return `plugin:${pluginId}`;
}

export interface PendingExternalPlugin {
  name: string;
  hash: string;
  trusted: boolean;
}

/** SHA-256 content pin for plugin trust/consent records (64 lowercase hex chars). */
export function hashPluginContent(content: string): string {
  return sha256Hex(content);
}

const pluginHash = hashPluginContent;

/** Identity shared by the renderer trust record and the backend approval list. */
function externalTrustId(name: string, hash: string): string {
  return `${name}@${hash}`;
}

/** Matches the backend's native confirmation batch size so partial approvals stay aligned. */
const TRUST_PROMPT_BATCH_SIZE = 5;

export class PluginManager {
  /** plugin list + enabled flags; bump-driven */
  readonly revision = new Store(0);
  /** #40: external scripts discovered in the vault but NOT yet trusted. */
  readonly pendingExternal = new Store<ReadonlyArray<PendingExternalPlugin>>([]);
  /** status bar items contributed by plugins (id -> text) */
  readonly statusBarItems = new Store<ReadonlyMap<string, string>>(new Map());
  /** element-based status bar items (compat addStatusBarItem); shell hosts the els */
  readonly statusBarElements = new Store<ReadonlyArray<{ id: string; el: HTMLElement }>>([]);
  /** ribbon icons (compat addRibbonIcon); each el carries its own click handler */
  readonly ribbonItems = new Store<ReadonlyArray<{ id: string; el: HTMLElement }>>([]);
  /** plugin settings sections (compat PluginSettingTab) rendered by SettingsModal */
  readonly settingsSections = new Store<ReadonlyArray<PluginSettingsSection>>([]);
  /** sidebar panels (compat registerView custom views) hosted by the App shell */
  readonly sidebarPanels = new Store<ReadonlyArray<SidebarPanelContribution>>([]);
  /** R130: the single compat file-menu provider (set per loader run, cleared on reload). Not a
   *  Store — collection is a synchronous call when a context menu opens, not a reactive render. */
  private fileMenuProvider: ((ctx: FileMenuContext) => MenuContribution[]) | null = null;
  private filesMenuProvider: ((ctx: FilesMenuContext) => MenuContribution[]) | null = null;

  private records = new Map<string, PluginRecord>();
  /** Optional bridge composer installed by the compat layer for isolated external files. */
  private sandboxBridgeOptionsFactory?: (record: {
    plugin: GeodePlugin;
    normalizedPermissions?: readonly PluginPermission[];
  }) => SandboxHostBridgeOptions;
  /** ids of plugins loaded from <vault>/.geode/plugins — unloaded on every reload */
  private externalIds = new Set<string>();
  /** Issue #72: compiled-in plugin id → default enabled flag, supplied by the
   *  settings row definitions. Core never imports the settings feature. */
  private builtinDefaults = new Map<string, boolean>();
  /** Ids whose enabled flag must not be written to global storage right now
   *  (initial profile-driven registration or a vault-scoped profile application). */
  private suppressPersist = new Set<string>();
  /** ADR-0007: typed core-service registry, seeded from the app handle. */
  readonly services = new ServiceRegistry();

  constructor(private app: Omit<AppHandle, "ui">) {
    this.seedCoreServices();
  }

  /** Seed the registry with the core singletons carried by the app handle. */
  private seedCoreServices(): void {
    this.services.provide("vault", this.app.vault);
    this.services.provide("metadata", this.app.metadata);
    this.services.provide("workspace", this.app.workspace);
    this.services.provide("commands", this.app.commands);
    this.services.provide("events", this.app.events);
    this.services.provide("documents", this.app.documents);
  }

  /** AppHandle handed to plugins, with disposer tracking per plugin. */
  private makeHandle(record: PluginRecord): AppHandle {
    const { commands, events } = this.app;
    const track = <T extends () => void>(d: T): T => {
      record.disposers.push(d);
      return d;
    };
    // ADR-0008: per-plugin capability gate. Legacy sources pass every check;
    // external sources are restricted to their declared permissions, minus the
    // user-revoked override layer (#403), read lazily so a runtime revocation
    // applies to the next call without reloading the plugin. The vault wrapper
    // is only installed for external records, so the legacy handle keeps
    // handing over the same Vault object identity.
    const gate = createCapabilityGate(
      {
        id: record.plugin.id,
        source: record.source,
        permissions: record.normalizedPermissions ?? record.plugin.permissions,
        revoked: () => this.getRevokedPermissions(record.plugin.id),
      },
      (err) => this.recordCapabilityDenied(record, err),
    );
    const vault =
      record.source === "external"
        ? wrapVaultWithCapabilityGate(this.app.vault, gate)
        : this.app.vault;
    return {
      ...this.app,
      vault,
      services: this.services,
      requestUrl: async (params) => {
        gate.check("network");
        return httpRequest(params);
      },
      clipboard: {
        writeText: async (text: string) => {
          gate.check("clipboard");
          const clipboard = globalThis.navigator?.clipboard;
          if (!clipboard?.writeText) {
            throw new Error("[plugins] clipboard is unavailable in this context");
          }
          await clipboard.writeText(text);
        },
      },
      commands: new Proxy(commands, {
        get: (target, prop) => {
          if (prop === "register") {
            return (cmd: Command) => track(target.register(cmd));
          }
          return Reflect.get(target, prop);
        },
      }) as CommandRegistry,
      events: new Proxy(events, {
        get: (target, prop) => {
          if (prop === "on") {
            return <E extends EventName>(event: E, handler: (p: EventMap[E]) => void) =>
              track(target.on(event, handler));
          }
          return Reflect.get(target, prop);
        },
      }) as EventBus,
      ui: {
        setStatusBarItem: (id, text) => {
          const scoped = `${record.plugin.id}:${id}`;
          const cur = this.statusBarItems.get();
          // R66: skip the Store write (and the App-root re-render it triggers) when
          // the text is unchanged — status items refresh on hot paths (cursor move,
          // every metadata revision). Register the cleanup disposer ONLY when the
          // item is newly added, so repeated refreshes don't grow record.disposers.
          if (cur.get(scoped) === text) return;
          const isNew = !cur.has(scoped);
          this.statusBarItems.update((m) => new Map(m).set(scoped, text));
          if (isNew) record.disposers.push(() => this.removeItem(scoped));
        },
        removeStatusBarItem: (id) => this.removeItem(`${record.plugin.id}:${id}`),
      },
    };
  }

  private removeItem(scopedId: string) {
    this.statusBarItems.update((m) => {
      if (!m.has(scopedId)) return m;
      const next = new Map(m);
      next.delete(scopedId);
      return next;
    });
  }

  /**
   * Register a plugin definition; enables it unless previously disabled,
   * its built-in default is off, or `opts.enabled` explicitly says otherwise.
   */
  async register(
    plugin: GeodePlugin,
    source: PluginSource = "builtin",
    opts?: RegisterOptions,
  ): Promise<void> {
    const safePlugin = stripInboundSandboxFlag(plugin);
    if (this.records.has(safePlugin.id)) {
      console.warn(`[plugins] duplicate plugin id: ${safePlugin.id}`);
      return;
    }
    const record: PluginRecord = {
      plugin: safePlugin,
      enabled: false,
      source,
      options: opts,
      disposers: [],
      consentId:
        opts?.consentId ??
        (source === "external" ? pluginConsentFallbackId(plugin.id) : undefined),
      ...(opts?.sandbox ? { sandbox: { file: opts.sandbox.file } } : {}),
    };
    this.records.set(plugin.id, record);
    const storedEnabled = this.loadEnabledSet()[plugin.id];
    const initiallyEnabled =
      opts?.enabled ??
      (storedEnabled !== undefined ? storedEnabled : (this.builtinDefaults.get(plugin.id) ?? true));
    if (opts?.persist === false) this.suppressPersist.add(plugin.id);
    try {
      if (initiallyEnabled) {
        await this.enable(plugin.id);
      } else {
        this.revision.update((n) => n + 1);
      }
    } finally {
      if (opts?.persist === false) this.suppressPersist.delete(plugin.id);
    }
  }

  async enable(id: string, opts?: { userAction?: boolean }): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.enabled) return;
    // Lifecycle latch: `enabled` only flips after `onload` resolves, so a second
    // enable() during the load would otherwise run onload (and re-register every
    // command) a second time. Join the attempt in flight instead.
    // A disable() that arrived earlier in the same load is superseded by this
    // later enable(); clear its pending cancel so the load publishes instead of
    // tearing down (enable -> disable -> enable while onload is still pending).
    if (record.loading) {
      record.cancelRequested = false;
      return record.loading;
    }
    record.lastError = undefined; // R258: clear any stale failure before this attempt
    record.cancelRequested = false;
    const load = this.runLoad(record, opts);
    record.loading = load;
    try {
      await load;
    } finally {
      if (record.loading === load) record.loading = undefined;
    }
  }

  /** Body of one `onload` attempt; `enable()` owns the latch around it. */
  private async runLoad(record: PluginRecord, opts?: { userAction?: boolean }): Promise<void> {
    const id = record.plugin.id;
    // ADR-0007: declared services must be present before onload runs. A missing
    // one keeps the plugin disabled and records an issue (same surface as an
    // onload failure); nothing has been registered yet, so there is nothing to
    // tear down. A later enable() retries once the service is available.
    // External scripts bypass the TS shape, so guard `inject` before `.filter`:
    // a non-array declaration is an invalid definition, not a throwaway TypeError.
    const rawInject = record.plugin.inject;
    if (rawInject !== undefined && !Array.isArray(rawInject)) {
      record.lastError = `invalid inject: expected an array of service names, got ${typeof rawInject} — plugin not loaded`;
      console.error(`[plugins] ${id} ${record.lastError}`);
      return;
    }
    const deps: readonly ServiceName[] = Array.isArray(rawInject) ? rawInject : [];
    const missing = deps.filter((name) => !this.services.has(name));
    if (missing.length > 0) {
      record.lastError = `missing required service(s): ${missing.join(", ")} — plugin not loaded`;
      console.error(`[plugins] ${id} ${record.lastError}`);
      return;
    }
    // ADR-0008: external scripts bypass the TS shape, so normalize `permissions`
    // through the parser before the gate derives the effective set. A non-array
    // value or an unknown entry is an invalid declaration: recorded as an issue
    // and treated as undeclared (the plugin still loads with an empty effective
    // set), instead of a generic TypeError inside the gate.
    if (record.source === "external") {
      const parsedPerms = parsePluginPermissions({ permissions: record.plugin.permissions });
      record.permissionNote = undefined;
      record.normalizedPermissions = undefined;
      const notes = parsedPerms.issues.map((issue) => issue.message);
      try {
        record.plugin.permissions = parsedPerms.permissions;
        // A non-strict caller or a silent setter may ignore the write; treat
        // that the same way as a thrown TypeError.
        if (record.plugin.permissions !== parsedPerms.permissions) {
          throw new TypeError("permissions declaration is read-only");
        }
        record.normalizedPermissions = parsedPerms.permissions;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notes.push(`declaration is not writable (${reason})`);
        record.normalizedPermissions = [];
      }
      if (notes.length > 0) {
        record.permissionNote = `invalid permissions: ${notes.join("; ")} — treated as undeclared`;
        console.warn(`[plugins] ${id} ${record.permissionNote}`);
      }
      // Empty declaration (omitted or []): keep the migration-period allow
      // policy with an empty effective set, and make the restriction explicit
      // at load time in the load log and on the settings page.
      const undeclared = notes.length === 0 && parsedPerms.permissions.length === 0;
      record.undeclaredPermissions = undeclared;
      if (undeclared) {
        console.warn(
          `[plugins] ${id} does not declare permissions; restricted capabilities will be denied`,
        );
      }
    }
    if (record.sandbox) {
      if (record.cancelRequested) {
        record.cancelRequested = false;
        return;
      }
      this.startSandbox(record);
      // An empty declaration is still a restricted execution mode; make that
      // visible on the same issue surface used by the consent dialog.
      if (record.permissionNote === undefined &&
          (record.normalizedPermissions ?? []).length === 0) {
        record.permissionNote = "none declared — running with restricted capabilities";
      }
      record.enabled = true;
      this.persistRecord(record);
      this.revision.update((n) => n + 1);
      if (opts?.userAction) {
        try {
          record.plugin.onUserEnable?.();
        } catch (err) {
          console.error(`[plugins] ${id} onUserEnable threw`, err);
        }
      }
      return;
    }
    try {
      await record.plugin.onload(this.makeHandle(record));
    } catch (err) {
      console.error(`[plugins] ${id} failed to load`, err);
      // R258: capture the real reason so the compat loader's report carries it
      // (not just a generic "see error above"). Native plugins are unaffected.
      record.lastError = err instanceof Error ? err.message : String(err);
      this.teardown(record);
      if (record.cancelRequested && this.records.get(id) === record) {
        // disable() raced a load that then failed: still save the disabled state,
        // or the plugin loads again on the next start.
        record.cancelRequested = false;
        this.persistRecord(record);
        this.revision.update((n) => n + 1);
      }
      return;
    }

    if (this.records.get(id) !== record) {
      // Unregistered while loading (external reload / uninstall): the record is
      // gone, so leave the user's persisted toggle alone and just clean up.
      this.teardown(record);
      return;
    }

    if (record.cancelRequested) {
      // disable() raced the load. Honouring it means never publishing the plugin
      // as enabled: tear the freshly registered commands down and persist the
      // disabled state the user asked for.
      record.cancelRequested = false;
      this.teardown(record);
      record.enabled = false;
      this.persistRecord(record);
      this.revision.update((n) => n + 1);
      return;
    }

    record.enabled = true;
    this.persistRecord(record);
    this.revision.update((n) => n + 1);
    if (opts?.userAction) {
      try {
        record.plugin.onUserEnable?.();
      } catch (err) {
        console.error(`[plugins] ${id} onUserEnable threw`, err);
      }
    }
  }

  disable(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    if (record.loading) {
      // onload is still pending and nothing is enabled yet: record the intent
      // and let the load's tail undo what it registered.
      record.cancelRequested = true;
      return;
    }
    if (!record.enabled) return;
    this.teardown(record);
    record.enabled = false;
    this.persistRecord(record);
    this.revision.update((n) => n + 1);
  }

  /**
   * ADR-0008: record a capability denial as an observable issue on the reused
   * `lastError` / `getIssues()` surface, and append a timestamped entry to the
   * #403 denial audit log. The gate still throws so the plugin's own callback
   * sees the failure; this only makes the denial surface under Settings →
   * Plugins instead of being swallowed.
   */
  private recordCapabilityDenied(record: PluginRecord, err: CapabilityDeniedError): void {
    record.lastError = err.message;
    console.error(`[plugins] capability denied: ${err.message}`);
    recordPluginDenial({
      pluginId: record.plugin.id,
      pluginName: getPluginName(record.plugin),
      source: record.source,
      permission: err.permission,
      reason: err.reason,
    });
    this.revision.update((n) => n + 1);
  }

  /**
   * Surface a real sandbox protocol rejection without overwriting a genuine
   * capability denial. Unrelated `postMessage` traffic only produces the
   * `"source"` / `"channel"` / `"not-started"` reasons and is ignored.
   */
  private recordSandboxRejected(record: PluginRecord, reason: string): void {
    if (!SANDBOX_OBSERVABLE_REJECTIONS.has(reason)) return;
    if (record.lastError !== undefined) return;
    record.lastError = `sandbox message rejected: ${reason}`;
    console.warn(`[plugins] ${record.plugin.id} ${record.lastError}`);
    this.revision.update((n) => n + 1);
  }

  private recordSandboxError(record: PluginRecord, err: unknown): void {
    record.lastError = err instanceof Error ? err.message : String(err);
    console.error(`[plugins] ${record.plugin.id} ${record.lastError}`);
    this.revision.update((n) => n + 1);
  }

  /**
   * Create the isolated host for one enabled record; never leak a previous one.
   * Only narrow functions cross into the host: command/status-bar proxies use
   * the instance-scoped ids supplied by the host, vault file listing is a plain
   * string array, and event delivery is restricted to whitelisted cloneable data.
   */
  private startSandbox(record: PluginRecord): void {
    const sandbox = record.sandbox;
    if (!sandbox) return;
    sandbox.host?.dispose();
    sandbox.host = undefined;

    const prefix = sandboxIdPrefix(record.plugin.id);
    const hostRef: { current?: SandboxHost } = {};
    const contributions = new Map<string, () => void>();
    let eventSeq = 0;
    const track = (key: string, dispose: () => void) => {
      contributions.get(key)?.();
      contributions.set(key, dispose);
    };
    const release = (key: string) => {
      const dispose = contributions.get(key);
      if (!dispose) return;
      contributions.delete(key);
      dispose();
    };
    record.disposers.push(() => {
      for (const dispose of contributions.values()) {
        try {
          dispose();
        } catch (err) {
          console.error(`[plugins] ${record.plugin.id} sandbox disposer threw`, err);
        }
      }
      contributions.clear();
    });

    const localIdOf = (scopedId: string): string =>
      scopedId.startsWith(prefix) ? scopedId.slice(prefix.length) : "";

    const services: Partial<SandboxCoreServices> = {
      registerCommand: (scopedId, meta) => {
        const localId = localIdOf(scopedId);
        if (localId === "") {
          throw new SandboxProtocolError("sandbox command id is outside this instance namespace");
        }
        if (this.app.commands.list().some((cmd) => cmd.id === scopedId)) {
          throw new SandboxProtocolError(`sandbox command "${localId}" is already registered`);
        }
        const remove = this.app.commands.register({
          id: scopedId,
          name: meta.name,
          callback: () => {
            const host = hostRef.current;
            if (!host) return;
            void host.invokeGuestCommand(localId).catch((err) => {
              if (err instanceof CapabilityDeniedError) return; // already surfaced via onDenied
              this.recordSandboxError(record, err);
            });
          },
        });
        const key = `cmd:${scopedId}`;
        track(key, remove);
        return () => release(key);
      },
      unregisterCommand: (scopedId) => {
        release(`cmd:${scopedId}`);
        this.app.commands.removeById(scopedId);
      },
      setStatusBarItem: (scopedId, text) => {
        // `scopedId` already carries the sandbox namespace; do not prefix again.
        const cur = this.statusBarItems.get();
        if (cur.get(scopedId) !== text) {
          this.statusBarItems.update((m) => new Map(m).set(scopedId, text));
        }
        track(`status:${scopedId}`, () => this.removeItem(scopedId));
      },
      removeStatusBarItem: (scopedId) => {
        release(`status:${scopedId}`);
        this.removeItem(scopedId);
      },
      listVaultFiles: () =>
        typeof this.app.vault.getFiles === "function"
          ? this.app.vault.getFiles().map((f) => f.path)
          : [],
      subscribeEvent: (event, handler) => {
        if (!isAllowedSandboxEvent(event)) {
          throw new SandboxProtocolError(`unknown sandbox event "${event}"`);
        }
        const unsubscribe = this.app.events.on(event as EventName, (payload) => {
          try {
            assertStructuredCloneable(payload);
            handler(payload);
          } catch (err) {
            console.warn(`[plugins] ${record.plugin.id} dropped non-cloneable event payload`, err);
          }
        });
        const key = `event:${event}:${++eventSeq}`;
        track(key, unsubscribe);
        return () => release(key);
      },
    };

    const composed = this.sandboxBridgeOptionsFactory?.(record) ?? {};
    const { services: bridgeServices, attachHost, ...bridgeHostOptions } = composed;
    const host = this.loadSandboxedExternal(
      { ...sandbox.file, permissions: record.normalizedPermissions ?? [] },
      {
        ...bridgeHostOptions,
        services: { ...services, ...bridgeServices },
        onDenied: (err) => {
          bridgeHostOptions.onDenied?.(err);
          this.recordCapabilityDenied(record, err);
        },
        onRejected: (reason) => {
          bridgeHostOptions.onRejected?.(reason);
          this.recordSandboxRejected(record, reason);
        },
        getRevokedPermissions: () => this.getRevokedPermissions(record.plugin.id),
      },
    );
    attachHost?.(host);
    hostRef.current = host;
    host.iframe.hidden = true;
    host.iframe.style.display = "none";
    sandbox.host = host;
    this.setSandboxHost(record.plugin.id, host);
    record.disposers.push(() => {
      host.dispose();
      if (sandbox.host === host) sandbox.host = undefined;
      if (record.sandboxHost === host) record.sandboxHost = undefined;
    });
  }

  /** Install a bridge composer for isolated external files (injected by the compat layer). */
  setSandboxBridgeOptionsFactory(
    factory: ((record: {
      plugin: GeodePlugin;
      normalizedPermissions?: readonly PluginPermission[];
    }) => SandboxHostBridgeOptions) | undefined,
  ): void {
    this.sandboxBridgeOptionsFactory = factory;
  }

  /** Attach/detach the active isolated host for a compat-owned record. */
  setSandboxHost(id: string, host?: SandboxHost): void {
    const record = this.records.get(id);
    if (record) record.sandboxHost = host;
  }

  /** Run `onunload` and release everything the plugin registered. */
  private teardown(record: PluginRecord): void {
    const id = record.plugin.id;
    try {
      record.plugin.onunload?.();
    } catch (err) {
      console.error(`[plugins] ${id} onunload threw`, err);
    }
    record.disposers.forEach((d) => d());
    record.disposers = [];
    const sandbox = record.sandbox;
    if (sandbox?.host) {
      sandbox.host.dispose();
      sandbox.host = undefined;
    }
    record.sandboxHost = undefined;
  }

  /**
   * Issue #72: supply the default enabled flag for compiled-in plugins. The
   * map comes from CORE_PLUGIN_ROWS via the settings feature; ids not present
   * here are ignored by resetToDefaults() rather than guessed at.
   */
  setBuiltinDefaults(defaults: Record<string, boolean>): void {
    this.builtinDefaults = new Map(Object.entries(defaults));
  }

  /**
   * Issue #72: restore every registered builtin whose id has a known default.
   * Only touches the `enabled` flag and `lastError` on builtin records — never
   * user notes, external `.geode/plugins` scripts or `.obsidian/plugins` files.
   * Returns the number of builtins actually back at their default state.
   */
  async resetToDefaults(): Promise<number> {
    const builtins = [...this.records.values()].filter((r) => r.source === "builtin");
    for (const record of builtins) record.lastError = undefined;

    let restored = 0;
    for (const record of builtins) {
      const desired = this.builtinDefaults.get(record.plugin.id);
      if (desired === undefined) continue;
      if (desired === record.enabled) {
        this.persistRecord(record);
        continue;
      }
      if (desired) await this.enable(record.plugin.id);
      else this.disable(record.plugin.id);

      const current = this.records.get(record.plugin.id);
      if (current?.enabled === desired && !current.lastError) restored++;
    }

    this.persistEnabled(); // re-merge (external/obsidian flags stay untouched)
    this.revision.update((n) => n + 1);
    return restored;
  }

  /**
   * Issue #71: plugins with a recorded onload failure. Independent of the
   * warning preference — muting confirmations must not hide broken plugins.
   */
  getIssues(): PluginIssue[] {
    return [...this.records.values()].flatMap((r) => {
      const issues: PluginIssue[] = [];
      if (r.lastError !== undefined) {
        issues.push({ plugin: r.plugin, source: r.source, message: r.lastError });
      }
      if (r.permissionNote !== undefined) {
        issues.push({ plugin: r.plugin, source: r.source, message: r.permissionNote });
      }
      return issues;
    });
  }

  /**
   * Apply a resolved profile to registered builtins without writing global
   * enabled flags: the profile state is scoped to the active vault, so a later
   * vault switch restores the other vault's state.
   */
  async applyBuiltinProfile(states: Record<string, boolean>): Promise<void> {
    const affected = new Set<string>();
    for (const [id, record] of this.records) {
      if (record.source !== "builtin") continue;
      const desired = states[id];
      if (desired === undefined || record.enabled === desired) continue;
      affected.add(id);
    }
    for (const id of affected) this.suppressPersist.add(id);
    try {
      for (const id of affected) {
        if (states[id]) await this.enable(id);
        else this.disable(id);
      }
    } finally {
      for (const id of affected) this.suppressPersist.delete(id);
    }
  }

  /** Ids of external plugins loaded without a `permissions` declaration. */
  getUndeclaredPermissionIds(): string[] {
    return [...this.records.values()]
      .filter((r) => r.undeclaredPermissions)
      .map((r) => r.plugin.id);
  }

  /* ---------- #403: runtime permission downgrade (user override layer) ---------- */

  /** Vault root used as the consent-store bucket for permission overrides. */
  private consentRoot(): string {
    try {
      const adapter = this.app.vault?.adapter as { getVaultPath?: () => string | null } | undefined;
      return adapter?.getVaultPath?.() ?? "";
    } catch {
      return "";
    }
  }

  /**
   * #403: capabilities the user revoked for this plugin. Only external plugins
   * have an override layer; everything else reports an empty list.
   */
  getRevokedPermissions(id: string): RevocablePluginPermission[] {
    const record = this.records.get(id);
    if (!record || record.source !== "external") return [];
    const consentId = record.consentId ?? pluginConsentFallbackId(id);
    const stored = getConsentRecord(this.consentRoot(), consentId)?.revokedPermissions;
    return stored ? [...stored] : [];
  }

  /** #403: declared / effective / revoked capabilities for the settings panel. */
  getPermissionState(id: string): {
    declared: PluginPermission[];
    effective: PluginPermission[];
    revoked: RevocablePluginPermission[];
  } {
    const record = this.records.get(id);
    if (!record) return { declared: [], effective: [], revoked: [] };
    const declared: PluginPermission[] =
      record.source === "external"
        ? [
            ...(record.normalizedPermissions ??
              parsePluginPermissions({ permissions: record.plugin.permissions }).permissions),
          ]
        : [...PLUGIN_PERMISSIONS];
    const revoked = this.getRevokedPermissions(id);
    const effective = [...deriveEffectivePermissions(record.source, declared, revoked)];
    return { declared, effective, revoked };
  }

  /**
   * #403: revoke one declared capability at runtime. The plugin stays enabled;
   * its next call to the revoked capability is refused at the seam and
   * recorded in the denial log. Only revocable capabilities are accepted, and
   * only external plugins have an override layer.
   */
  revokePluginPermission(id: string, permission: RevocablePluginPermission): void {
    if (!isRevocablePermission(permission)) return;
    this.updateRevokedPermissions(id, (current) =>
      current.includes(permission) ? current : [...current, permission],
    );
  }

  /** #403: undo one revocation (the capability is available again if declared). */
  restorePluginPermission(id: string, permission: RevocablePluginPermission): void {
    if (!isRevocablePermission(permission)) return;
    this.updateRevokedPermissions(id, (current) => current.filter((item) => item !== permission));
  }

  /** #403: single-plugin reset — clear every revocation for this plugin. */
  resetPluginPermissions(id: string): void {
    this.updateRevokedPermissions(id, () => []);
  }

  private updateRevokedPermissions(
    id: string,
    transform: (current: RevocablePluginPermission[]) => readonly RevocablePluginPermission[],
  ): void {
    const record = this.records.get(id);
    if (!record || record.source !== "external") return;
    const consentId = record.consentId ?? pluginConsentFallbackId(id);
    const root = this.consentRoot();
    // CR-003: a permission override must never create a consent / trust record.
    // Double-guarded together with setConsentRevokedPermissions().
    if (!this.hasConsent(root, consentId)) return;
    const current = getConsentRecord(root, consentId)?.revokedPermissions ?? [];
    const next = normalizeRevokedPermissions(transform([...current]));
    const unchanged =
      next.length === current.length && next.every((permission, index) => permission === current[index]);
    if (unchanged) return;
    setConsentRevokedPermissions(root, consentId, next);
    this.revision.update((n) => n + 1);
  }

  /** Persist one record's enabled flag — external hook wins over localStorage. */
  private persistRecord(record: PluginRecord) {
    if (this.suppressPersist.has(record.plugin.id) || record.options?.profileManaged) return;
    if (record.options?.persistEnabled) {
      try {
        record.options.persistEnabled(record.enabled);
      } catch (err) {
        console.error(`[plugins] persistEnabled hook for ${record.plugin.id} threw`, err);
      }
      return;
    }
    this.persistEnabled();
  }

  /**
   * Tear a plugin down and drop its record entirely WITHOUT persisting
   * enabled:false (used by compat/external reloads — the user's last toggle
   * must survive a reload).
   */
  unregister(id: string): void {
    this.removeRecord(id);
  }

  /**
   * Tear down and remove an installed plugin:
   * - isolated `.geode/plugins` scripts stop their iframe runtime and keep the
   *   disabled flag via the normal persistence path (source files stay on disk);
   * - Obsidian community plugins additionally drop their enabled entry from
   *   community-plugins.json and delete `.obsidian/plugins/<dir>`.
   * Built-in plugins and in-process `.geode` dev scripts are unaffected.
   * DATA-SAFETY: for community plugins the folder name is validated as a single
   * safe path segment (the Rust backend has safe_join, the Memory adapter does not).
   */
  async uninstall(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    if (record.sandbox) {
      // Isolated `.geode/plugins` scripts have no id→file map: stop the iframe
      // runtime, drop the record and persist disabled through the record hook.
      record.enabled = false;
      this.persistRecord(record);
      this.removeRecord(id);
      return;
    }
    if (record.source !== "obsidian") return;
    // delete the ON-DISK folder, which may differ from the manifest id (the
    // loader warns on mismatch) — using `id` here would silently miss the real
    // folder or clobber a *different* plugin whose folder == this manifest id
    const dir = record.options?.installDir ?? id;
    if (!dir || /[\\/]/.test(dir) || dir.includes("..") || dir.startsWith(".")) {
      console.error(`[plugins] refusing to uninstall unsafe plugin dir: ${dir}`);
      return;
    }
    // 1. stop the runtime first (onunload + disposers) so the plugin can't write
    //    its data.json while we delete the folder
    this.removeRecord(id);
    // 2. drop the id from community-plugins.json via the registered hook (keeps
    //    core out of the compat persistence layer)
    try {
      record.options?.persistEnabled?.(false);
    } catch (err) {
      console.error(`[plugins] uninstall: persistEnabled(false) for ${id} threw`, err);
    }
    // 3. delete the plugin folder (recursive; includes its data.json config)
    try {
      await this.app.vault.remove(`.obsidian/plugins/${dir}`);
    } catch (err) {
      console.error(`[plugins] uninstall: removing .obsidian/plugins/${dir} threw`, err);
    }
  }

  /**
   * Tear a plugin down and drop its record entirely (used when reloading
   * external plugins). Unlike disable(), this does NOT persist `enabled:false`
   * for the id — the user's last toggle must survive a reload.
   */
  private removeRecord(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    if (record.enabled || record.sandbox?.host) {
      this.teardown(record);
      record.enabled = false;
    }
    this.records.delete(id);
    this.revision.update((n) => n + 1);
  }

  /**
   * #40: DISCOVER external plugins without executing them. Opening a vault is
   * not consent to run its code. Only files explicitly trusted by the user
   * (per vault root + file hash) are evaluated; a new/changed script is listed
   * in Settings → Plugins and requires a native confirmation to enable.
   */
  async loadExternal(vault: Vault): Promise<void> {
    for (const id of [...this.externalIds]) this.removeRecord(id);
    this.externalIds.clear();

    // A10 safe mode: community scripts stay unloaded; builtins are untouched.
    if (pluginSafeMode.get()) {
      this.pendingExternal.set([]);
      return;
    }

    let files: Array<{ name: string; content: string }>;
    try {
      files = await vault.adapter.listPluginFiles();
    } catch (err) {
      console.error("[plugins] failed to list external plugin files", err);
      this.pendingExternal.set([]);
      return;
    }
    const root = vault.adapter.getVaultPath() ?? "";
    const entries = files.map((file) => ({ file, hash: pluginHash(file.content) }));
    const pending: PendingExternalPlugin[] = entries.map(({ file, hash }) => ({
      name: file.name,
      hash,
      trusted: this.isTrusted(root, file.name, hash),
    }));
    this.pendingExternal.set(pending);
    const trusted = entries.filter(({ file, hash }) =>
      this.isTrusted(root, file.name, hash),
    );
    if (trusted.length === 0) return;

    // A renderer-side trust record is not a backend approval: confirm the same
    // `name@hash` identities against the persisted allowlist before evaluation so
    // a forged localStorage entry cannot bypass the native trust gate. Confirm in
    // the backend's batch size so a declined batch only marks that batch (and
    // anything after it) as untrusted, leaving approved batches trusted.
    if (isTauri()) {
      const { invoke } = await import("@tauri-apps/api/core");
      for (let i = 0; i < trusted.length; i += TRUST_PROMPT_BATCH_SIZE) {
        const batch = trusted.slice(i, i + TRUST_PROMPT_BATCH_SIZE);
        const ids = new Set(
          batch.map(({ file, hash }) => externalTrustId(file.name, hash)),
        );
        let approved = false;
        try {
          approved = await invoke<boolean>("plugin_trust_prompt", {
            names: [...ids],
          });
        } catch (err) {
          console.error("[plugins] plugin_trust_prompt failed", err);
        }
        if (!approved) {
          const denied = new Set(
            trusted
              .slice(i)
              .map(({ file, hash }) => externalTrustId(file.name, hash)),
          );
          this.pendingExternal.update((list) =>
            list.map((p) =>
              denied.has(externalTrustId(p.name, p.hash)) ? { ...p, trusted: false } : p,
            ),
          );
          return;
        }
        for (const { file } of batch) {
          try {
            await this.evaluateExternalFile(file, root, false);
          } catch (err) {
            console.error(`[plugins] failed to load trusted ${file.name}`, err);
          }
        }
      }
      return;
    }

    for (const { file } of trusted) {
      try {
        await this.evaluateExternalFile(file, root, false);
      } catch (err) {
        console.error(`[plugins] failed to load trusted ${file.name}`, err);
      }
    }
  }

  /** Explicit user action: native prompt → remember trust → evaluate once. */
  async trustExternalFile(vault: Vault, name: string): Promise<void> {
    const files = await vault.adapter.listPluginFiles();
    const file = files.find((f) => f.name === name);
    if (!file) return;
    const root = vault.adapter.getVaultPath() ?? "";
    const hash = pluginHash(file.content);
    if (isTauri()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const ok = await invoke<boolean>("plugin_trust_prompt", {
        names: [externalTrustId(name, hash)],
      });
      if (!ok) return;
    }
    this.recordTrust(root, name, hash);
    await this.evaluateExternalFile(file, root, true);
    this.pendingExternal.update((list) =>
      list.map((p) => (p.name === name && p.hash === hash ? { ...p, trusted: true } : p)),
    );
  }

  private hasTrustRecord(root: string, key: string): boolean {
    return getConsentRecord(root, key) !== undefined;
  }

  private isTrusted(root: string, name: string, hash: string): boolean {
    return this.hasTrustRecord(root, externalTrustId(name, hash));
  }

  private rememberTrust(root: string, key: string): void {
    try {
      rememberConsentRecord(root, key);
    } catch {
      /* localStorage unavailable — trust lasts for this session only */
    }
  }

  private recordTrust(root: string, name: string, hash: string): void {
    this.rememberTrust(root, externalTrustId(name, hash));
  }

  /**
   * A10: whether a consent record was remembered for this vault. Backed by the
   * versioned consent store (`src/core/pluginConsent.ts`): legacy
   * `geode.plugins.trusted.v1` string entries stay readable and current
   * `geode.plugins.trusted.v2` records add the #403 permission-override field
   * (`revokedPermissions`). `record` is a caller-formed identity string (e.g.
   * `obsidian:<dir>:<id>@<content-hash>`).
   */
  hasConsent(root: string, record: string): boolean {
    return this.hasTrustRecord(root, record);
  }

  /**
   * CR-003: read-only trust check for a registered external plugin, resolved
   * through its own consent identity (`consentId` or `plugin:<id>`). Never
   * creates trust; the settings UI uses it to gate the permission panel so an
   * untrusted plugin cannot be given a consent record via "revoke permissions".
   */
  hasPluginConsent(id: string): boolean {
    const record = this.records.get(id);
    if (!record || record.source !== "external") return false;
    const consentId = record.consentId ?? pluginConsentFallbackId(id);
    return this.hasConsent(this.consentRoot(), consentId);
  }

  /**
   * A10: persist a remembered consent decision (see `hasConsent`). Writes the
   * current v2 store without clobbering existing permission overrides.
   */
  recordConsent(root: string, record: string): void {
    this.rememberTrust(root, record);
  }

  /** ONLY called for previously trusted files, or after an explicit prompt. */
  private async evaluateExternalFile(
    file: { name: string; content: string },
    vaultRoot: string,
    userAction: boolean,
  ): Promise<void> {
    const manifest = parseExternalPluginManifest(file.content);
    if (isSandboxManifest(manifest)) {
      await this.registerSandboxedExternalFile(file, manifest, userAction);
      return;
    }
    const collected: unknown[] = [];
    const geode = {
      registerPlugin: (p: unknown) => {
        collected.push(p);
      },
    };
    const moduleObj: { exports: unknown } = { exports: {} };
    // Trusted, user-approved local code — still unsandboxed by design.
    const run = new Function("geode", "module", "exports", file.content);
    run(geode, moduleObj, moduleObj.exports);
    if (collected.length === 0) {
      const ex = moduleObj.exports;
      if (isGeodePlugin(ex)) {
        collected.push(ex);
      } else if (typeof ex === "object" && ex !== null && "default" in ex) {
        collected.push((ex as { default: unknown }).default);
      }
    }
    if (collected.length === 0) {
      console.error(
        `[plugins] ${file.name}: no plugin registered — call geode.registerPlugin(...) or set module.exports`,
      );
      return;
    }
    // #403: permission overrides live on the content-pinned consent record so
    // they survive reloads and follow the trusted file identity.
    const consentId = externalTrustId(file.name, pluginHash(file.content));
    for (const candidate of collected) {
      if (!isGeodePlugin(candidate)) {
        console.error(
          `[plugins] ${file.name}: invalid plugin shape (need string id, string-or-function name, onload function)`,
        );
        continue;
      }
      if (this.records.has(candidate.id)) {
        console.error(
          `[plugins] ${file.name}: id "${candidate.id}" collides with an existing plugin — skipped`,
        );
        continue;
      }
      // A user who disabled a trusted plugin stays disabled on later opens.
      const enabled = this.loadEnabledSet()[candidate.id] !== false;
      await this.register(candidate, "external", { enabled, consentId });
      this.externalIds.add(candidate.id);
      if (userAction) this.enable(candidate.id, { userAction: true });
    }
  }

  /**
   * Register a trusted external file that opted into isolated execution.
   * Its source is never evaluated in the host realm; the iframe bootstrap
   * receives the raw text and the host gates every bridge call by the
   * normalized manifest permissions.
   */
  private async registerSandboxedExternalFile(
    file: { name: string; content: string },
    manifest: ExternalPluginManifest,
    userAction: boolean,
  ): Promise<void> {
    const id = typeof manifest.id === "string" && manifest.id.length > 0
      ? manifest.id
      : file.name.replace(/\.js$/i, "");
    const name = typeof manifest.name === "string" && manifest.name.length > 0
      ? manifest.name
      : file.name;
    if (this.records.has(id)) {
      console.error(
        `[plugins] ${file.name}: id "${id}" collides with an existing plugin — skipped`,
      );
      return;
    }
    const plugin: GeodePlugin = {
      id,
      name,
      description: typeof manifest.description === "string" ? manifest.description : undefined,
      version: typeof manifest.version === "string" ? manifest.version : undefined,
      // Keep the raw declaration so runLoad normalizes it through the parser
      // and records any invalid/unknown entries on the issue surface.
      permissions: manifest.permissions as PluginPermission[] | undefined,
      // The iframe bootstrap executes `content`; no host-realm onload runs.
      onload: () => {},
    };
    const enabled = this.loadEnabledSet()[id] !== false;
    await this.register(plugin, "external", {
      enabled,
      consentId: externalTrustId(file.name, pluginHash(file.content)),
      sandbox: {
        file: {
          name: file.name,
          content: file.content,
          permissions: manifest.permissions,
          id,
          sandbox: true,
        },
      },
    });
    this.externalIds.add(id);
    if (userAction) this.enable(id, { userAction: true });
  }

  /**
   * Opt-in entry (issue #236, phase 1): run an already-trusted external plugin
   * file in an isolated iframe bridge instead of the in-process `new Function`
   * path. `loadExternal` / `trustExternalFile` never call this automatically,
   * so built-in plugins, the Obsidian compatibility layer and existing
   * external loading behavior are unchanged.
   *
   * Only narrow service functions are handed to the host; the raw `Vault`,
   * `vault.adapter`, `window`, `fetch`, `XHR`, clipboard and the privileged
   * `geode` handle never cross the boundary. Callers own the returned host's
   * `dispose()` lifecycle. Files with a `sandbox: true` manifest are routed
   * here by `loadExternal` / `trustExternalFile` after trust is granted.
   */
  loadSandboxedExternal(
    file: SandboxExternalFile,
    options: SandboxHostBridgeOptions = {},
  ): SandboxHost {
    const parsed = parsePluginPermissions(file);
    if (parsed.issues.length > 0) {
      console.warn(
        `[plugins] ${file.name} invalid permissions: ${parsed.issues.map((i) => i.message).join("; ")} — treated as undeclared`,
      );
    }
    const { services: extraServices, ...hostOptions } = options;
    const services: SandboxCoreServices = {
      readVaultFile: (path) => this.app.vault.read(path),
      writeVaultFile: (path, content) => this.app.vault.modify(path, content),
      requestUrl: (params) => httpRequest(params),
      clipboardWriteText: async (text) => {
        const clipboard = globalThis.navigator?.clipboard;
        if (!clipboard?.writeText) {
          throw new SandboxProtocolError("clipboard is unavailable in this context");
        }
        await clipboard.writeText(text);
      },
      ...extraServices,
    };
    const host = new SandboxHost({
      pluginId: typeof file.id === "string" && file.id.length > 0 ? file.id : file.name,
      declaredPermissions: parsed.permissions,
      services,
      pluginSource: file.content,
      ...hostOptions,
    });
    host.start();
    return host;
  }

  /* ---------- element-based UI contributions (compat layer; shell hosts them) ---------- */

  addStatusBarElement(id: string, el: HTMLElement): () => void {
    this.statusBarElements.update((arr) => [...arr.filter((x) => x.id !== id), { id, el }]);
    return () => this.statusBarElements.update((arr) => arr.filter((x) => x.id !== id));
  }

  addRibbonElement(id: string, el: HTMLElement): () => void {
    this.ribbonItems.update((arr) => [...arr.filter((x) => x.id !== id), { id, el }]);
    return () => this.ribbonItems.update((arr) => arr.filter((x) => x.id !== id));
  }

  addSidebarPanel(panel: SidebarPanelContribution): () => void {
    this.sidebarPanels.update((arr) => [...arr.filter((x) => x.id !== panel.id), panel]);
    // dispose by object identity, so a later same-id registration is not torn
    // down by a stale disposer
    return () => this.sidebarPanels.update((arr) => arr.filter((x) => x !== panel));
  }

  /** R130: register the compat file-menu provider (one per loader run). The disposer clears it
   *  only if still current, so a reload's re-register isn't torn down by a stale disposer. */
  registerFileMenuProvider(fn: (ctx: FileMenuContext) => MenuContribution[]): () => void {
    this.fileMenuProvider = fn;
    return () => {
      if (this.fileMenuProvider === fn) this.fileMenuProvider = null;
    };
  }

  /** R130: collect plugin-contributed items for a file/folder context menu (synchronous; [] when
   *  there is no provider or it throws). The Explorer calls this while opening its R93 menu. */
  collectFileMenu(ctx: FileMenuContext): MenuContribution[] {
    try {
      return this.fileMenuProvider?.(ctx) ?? [];
    } catch (err) {
      console.warn("[menus] file-menu provider threw", err);
      return [];
    }
  }

  /** R139: register the compat files-menu (multi-file) provider — independent of the single-file one,
   *  mirroring Obsidian's separate file-menu / files-menu events. */
  registerFilesMenuProvider(fn: (ctx: FilesMenuContext) => MenuContribution[]): () => void {
    this.filesMenuProvider = fn;
    return () => {
      if (this.filesMenuProvider === fn) this.filesMenuProvider = null;
    };
  }

  /** R139: collect plugin-contributed items for a MULTI-file context menu (synchronous; [] on no
   *  provider / throw). The Explorer calls this when right-clicking inside a multi-selection. */
  collectFilesMenu(ctx: FilesMenuContext): MenuContribution[] {
    try {
      return this.filesMenuProvider?.(ctx) ?? [];
    } catch (err) {
      console.warn("[menus] files-menu provider threw", err);
      return [];
    }
  }

  addSettingsSection(section: PluginSettingsSection): () => void {
    this.settingsSections.update((arr) => [
      ...arr.filter((x) => x.id !== section.id),
      section,
    ]);
    return () => this.settingsSections.update((arr) => arr.filter((x) => x.id !== section.id));
  }

  list(): Array<{
    plugin: GeodePlugin;
    enabled: boolean;
    source: PluginSource;
    /** Derived from the manager's isolated host descriptor, never from plugin fields. */
    sandboxed: boolean;
  }> {
    return [...this.records.values()].map((r) => ({
      plugin: r.plugin,
      enabled: r.enabled,
      source: r.source,
      sandboxed: r.sandbox !== undefined || r.sandboxHost !== undefined,
    }));
  }

  isEnabled(id: string): boolean {
    return this.records.get(id)?.enabled ?? false;
  }

  /** R258: the last onload() failure message for a plugin (used by the compat
   *  loader's report so a failed real plugin surfaces its real reason). */
  getLastError(id: string): string | undefined {
    return this.records.get(id)?.lastError;
  }

  private loadEnabledSet(): Record<string, boolean> {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      return parsed as Record<string, boolean>;
    } catch {
      return {};
    }
  }

  private persistEnabled() {
    // merge over the stored map so flags for plugins that are not registered
    // yet (e.g. external ones, loaded after the builtins) are not erased;
    // records with an external persistence hook never enter localStorage
    const map = this.loadEnabledSet();
    for (const [id, r] of this.records) {
      if (!r.options?.persistEnabled && !r.options?.profileManaged) map[id] = r.enabled;
    }
    try {
      localStorage.setItem(ENABLED_KEY, JSON.stringify(map));
    } catch {
      /* ignore */
    }
  }
}
