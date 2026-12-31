/**
 * Opt-in isolated loader for read-only Obsidian-compatible plugins.
 *
 * Community plugins whose manifest declares `sandbox: true` (or whose id is
 * explicitly named by a caller) are evaluated inside an opaque-origin iframe
 * instead of the host `new Function` path. Discovery, manifest validation,
 * content-pinned consent and enabled-state persistence reuse the existing
 * community-plugin flow; the resulting `GeodePlugin` is registered with the
 * `obsidian` source so enable/disable/uninstall/dispose follow the normal
 * `PluginManager` lifecycle.
 *
 * Only the read-only `vault.read` capability is handed to the frame. Write,
 * network, clipboard, status bar and DOM/UI services are replaced by rejection
 * stubs; no host singleton crosses the boundary.
 */
import type { AppHandle, GeodePlugin, PluginManager } from "@core/plugins";
import { hashPluginContent } from "@core/plugins";
import type { ObsidianPluginSource, Vault } from "@core/vault";
import { parsePluginPermissions, type PluginPermission } from "@core/pluginPermissions";
import { pluginSafeMode } from "@core/pluginSafeMode";
import type { EventName } from "@core/events";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import {
  assertStructuredCloneable,
  isAllowedSandboxEvent,
  SandboxProtocolError,
  sandboxIdPrefix,
  type SandboxCoreServices,
  type SandboxHost,
} from "@core/pluginSandbox";
import { Store } from "@core/store";
import { confirmAction } from "@core/confirm";
import { t } from "@core/i18n";
import { persistEnabledId, readEnabledIds, type ObsidianPluginReport } from "./loader";
import { buildObsidianGuestSource } from "./sandboxGuest";
import {
  composePhase3SandboxBridges,
  handlePhase3UiEnvelope,
  resolvePhase3Permissions,
} from "./sandboxComposition";
import { apiVersion, semverCompare } from "./util";

/** Read-only permissions available to this isolated Obsidian tier. */
const READONLY_PERMISSIONS: ReadonlySet<PluginPermission> = new Set(["vault.read"]);

/** Plugin ids explicitly configured to stay on the legacy in-process path. */
export const sandboxInProcessFallbackIds = new Store<ReadonlySet<string>>(new Set());

/** Update the user/settings-controlled in-process fallback list. */
export function setSandboxInProcessFallbackIds(ids: readonly string[]): void {
  sandboxInProcessFallbackIds.set(new Set(ids));
}

function bridgeChannelToken(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const OBSERVABLE_REJECTIONS: ReadonlySet<string> = new Set([
  "origin",
  "payload",
  "direction",
  "event-payload",
]);

export interface ObsidianSandboxIssue {
  pluginId: string;
  message: string;
}

/** Observable denials / protocol rejections for isolated Obsidian plugins. */
export const obsidianSandboxIssues = new Store<readonly ObsidianSandboxIssue[]>([]);

function recordIssue(pluginId: string, message: string): void {
  obsidianSandboxIssues.update((list) => [...list.slice(-49), { pluginId, message }]);
  console.error(`[obsidian-sandbox] ${pluginId}: ${message}`);
}

interface RawManifest {
  sandbox?: unknown;
  id?: unknown;
  name?: unknown;
  version?: unknown;
  minAppVersion?: unknown;
  author?: unknown;
  description?: unknown;
  permissions?: unknown;
  [key: string]: unknown;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Intersect declared manifest permissions with the read-only tier's capability set. */
export function resolveReadOnlyPermissions(manifest: object): PluginPermission[] {
  return parsePluginPermissions(manifest).permissions.filter((p) => READONLY_PERMISSIONS.has(p));
}

let sandboxLoadedIds: string[] = [];

/** Unregister previously isolated Obsidian records before a reload. */
export function unloadSandboxedObsidianPlugins(plugins: PluginManager): void {
  for (const id of sandboxLoadedIds.splice(0)) plugins.unregister(id);
}

export interface SandboxPluginLoadOptions {
  /** Already validated manifest from the discovery pipeline. */
  manifest?: object;
  /** Enabled ids read from community-plugins.json (avoids a second config read). */
  enabledIds?: readonly string[];
  /** The caller already completed the identical content-pinned consent check. */
  consentGranted?: boolean;
}

/**
 * Load one explicitly opted-in community plugin into an isolated iframe.
 * Trust, manifest validation and consent are never bypassed: standalone
 * callers run the full check, while the compat loader passes its result.
 */
export async function loadSandboxedObsidianPlugin(
  app: Omit<AppHandle, "ui"> & { plugins: PluginManager },
  vault: Vault,
  source: ObsidianPluginSource,
  options: SandboxPluginLoadOptions = {},
): Promise<ObsidianPluginReport> {
  const plugins = app.plugins;
  let raw: RawManifest;
  if (options.manifest) {
    raw = options.manifest as unknown as RawManifest;
  } else {
    try {
      raw = JSON.parse(source.manifestJson) as RawManifest;
    } catch {
      return { id: source.dir, status: "skipped", detail: "invalid manifest JSON" };
    }
    if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.name) || !isNonEmptyString(raw.version)) {
      return { id: source.dir, status: "skipped", detail: "missing id/name/version" };
    }
    if (plugins.list().some((r) => r.plugin.id === raw.id)) {
      return { id: String(raw.id), status: "skipped", detail: "id collision with a host plugin" };
    }
  }
  const id = String(raw.id);
  const name = String(raw.name);
  const version = String(raw.version);
  const parsedPerms = parsePluginPermissions(raw);
  const permissionWarning =
    parsedPerms.issues.length > 0
      ? parsedPerms.issues.map((issue) => issue.message).join("; ")
      : undefined;
  const declaredPermissions = resolvePhase3Permissions(raw);
  let minAppWarning: string | undefined;
  if (isNonEmptyString(raw.minAppVersion) && semverCompare(raw.minAppVersion, apiVersion) > 0) {
    minAppWarning = `requires app ${raw.minAppVersion} (ADKM reports ${apiVersion})`;
  }

  if (!options.consentGranted) {
    const root = vault.adapter.getVaultPath() ?? "";
    const consentKey = `obsidian:${source.dir}:${id}@${hashPluginContent(source.mainJs)}`;
    if (!plugins.hasConsent(root, consentKey)) {
      const permLabel =
        declaredPermissions.length > 0
          ? declaredPermissions.join(", ")
          : t("settings.pluginNoDeclaredPermissions");
      const approved = await confirmAction(
        t("settings.pluginConsentBody", {
          name,
          source: source.dir,
          permissions: permLabel,
        }),
        t("settings.pluginConsentTitle"),
      );
      if (!approved) {
        return {
          id,
          status: "skipped",
          detail: "not consented to load",
          ...(permissionWarning ? { permissionWarning } : {}),
        };
      }
      plugins.recordConsent(root, consentKey);
    }
  }

  const manifest: Record<string, unknown> = {
    ...raw,
    id,
    name,
    version,
    dir: `.obsidian/plugins/${source.dir}`,
    permissions: declaredPermissions,
    sandbox: true,
  };
  const guestSource = buildObsidianGuestSource({
    pluginId: id,
    mainJs: source.mainJs,
    manifest,
    permissions: declaredPermissions,
    vaultName: "",
    phase3: true,
  });

  let host: SandboxHost | undefined;
  let styleEl: HTMLStyleElement | null = null;
  const removeStyles = (): void => {
    styleEl?.remove();
    styleEl = null;
  };

  const wrapper: GeodePlugin = {
    id,
    name,
    description: isNonEmptyString(raw.description) ? raw.description : undefined,
    version,
    permissions: [...declaredPermissions],
    onload: () => {
      const contributions = new Map<string, () => void>();
      const hostRef: { current?: SandboxHost } = {};
      let eventSeq = 0;
      const track = (key: string, dispose: () => void): void => {
        contributions.get(key)?.();
        contributions.set(key, dispose);
      };
      const release = (key: string): void => {
        const dispose = contributions.get(key);
        if (!dispose) return;
        contributions.delete(key);
        dispose();
      };
      const prefix = sandboxIdPrefix(id);
      const localIdOf = (scopedId: string): string =>
        scopedId.startsWith(prefix) ? scopedId.slice(prefix.length) : "";

      const coreServices: Partial<SandboxCoreServices> = {
        registerCommand: (scopedId, meta) => {
          const localId = localIdOf(scopedId);
          if (localId === "") {
            throw new SandboxProtocolError("sandbox command id is outside this instance namespace");
          }
          if (app.commands.list().some((cmd) => cmd.id === scopedId)) {
            throw new SandboxProtocolError(`sandbox command "${localId}" is already registered`);
          }
          const remove = app.commands.register({
            id: scopedId,
            name: meta.name,
            callback: () => {
              const current = hostRef.current;
              if (!current) return;
              void current.invokeGuestCommand(localId).catch((err: unknown) => {
                if (err instanceof CapabilityDeniedError) return; // surfaced via onDenied
                recordIssue(id, err instanceof Error ? err.message : String(err));
              });
            },
          });
          const key = `cmd:${scopedId}`;
          track(key, remove);
          return () => release(key);
        },
        unregisterCommand: (scopedId) => {
          release(`cmd:${scopedId}`);
          app.commands.removeById(scopedId);
        },
        listVaultFiles: () =>
          typeof app.vault.getFiles === "function"
            ? app.vault.getFiles().map((f) => f.path)
            : [],
        subscribeEvent: (event, handler) => {
          if (!isAllowedSandboxEvent(event)) {
            throw new SandboxProtocolError(`unknown sandbox event "${event}"`);
          }
          const unsubscribe = app.events.on(event as EventName, (payload) => {
            try {
              assertStructuredCloneable(payload);
              handler(payload);
            } catch (err) {
              recordIssue(id, `dropped non-cloneable event payload: ${err instanceof Error ? err.message : String(err)}`);
            }
          });
          const key = `event:${event}:${++eventSeq}`;
          track(key, unsubscribe);
          return () => release(key);
        },
      };

      const composed = composePhase3SandboxBridges({
        app,
        pluginId: id,
        declaredPermissions,
        coreServices,
        channel: bridgeChannelToken(),
        onDenied: (err) => recordIssue(id, `capability denied: ${err.message}`),
        onError: (err, handleId) => recordIssue(id, `ui handle ${handleId}: ${err.message}`),
      });
      host = plugins.loadSandboxedExternal(
        {
          name: `${source.dir}/main.js`,
          content: guestSource,
          permissions: declaredPermissions,
          id,
          sandbox: true,
        },
        {
          services: composed.services,
          methodCapabilities: composed.methodCapabilities,
          channel: composed.uiChannel,
          uiMessageType: composed.uiMessageType,
          uiMessageHandler: (envelope) => handlePhase3UiEnvelope(composed.uiServices, envelope),
          disposeHooks: composed.disposeHooks,
          guestBridgeBootstrap: composed.guestBridgeBootstrap,
          onDenied: (err) => recordIssue(id, `capability denied: ${err.message}`),
          onRejected: (reason) => {
            if (OBSERVABLE_REJECTIONS.has(reason)) recordIssue(id, `sandbox message rejected: ${reason}`);
          },
        },
      );
      composed.attachHost(host);
      plugins.setSandboxHost(id, host);
      hostRef.current = host;
      host.iframe.hidden = true;
      host.iframe.style.display = "none";
      if (source.stylesCss) {
        styleEl = document.createElement("style");
        styleEl.setAttribute("data-obsidian-plugin", id);
        styleEl.textContent = source.stylesCss;
        document.head.appendChild(styleEl);
      }
      // The host owns every contribution disposer and releases them on dispose().
    },
    onunload: () => {
      try {
        host?.dispose();
      } finally {
        plugins.setSandboxHost(id, undefined);
        host = undefined;
        removeStyles();
      }
    },
  };

  const enabledIds = options.enabledIds ?? (await readEnabledIds(vault));
  const enabled = enabledIds.includes(id);
  try {
    await plugins.register(wrapper, "obsidian", {
      enabled,
      persistEnabled: (on) => persistEnabledId(vault, id, on),
      installDir: source.dir,
    });
  } catch (err) {
    return {
      id,
      status: "failed",
      detail: err instanceof Error ? err.message : String(err),
      ...(minAppWarning ? { minAppWarning } : {}),
      ...(permissionWarning ? { permissionWarning } : {}),
    };
  }
  if (!sandboxLoadedIds.includes(id)) sandboxLoadedIds.push(id);
  if (enabled && !plugins.isEnabled(id)) {
    return {
      id,
      status: "failed",
      detail: plugins.getLastError(id) ?? "onload failed (see error above)",
      ...(minAppWarning ? { minAppWarning } : {}),
      ...(permissionWarning ? { permissionWarning } : {}),
    };
  }
  return {
    id,
    status: enabled ? "enabled" : "disabled",
    ...(minAppWarning ? { minAppWarning } : {}),
    ...(permissionWarning ? { permissionWarning } : {}),
  };
}

export interface SandboxDiscoveryOptions {
  /** Restrict loading to these plugin folder names or manifest ids. */
  pluginIds?: readonly string[];
}

/**
 * Discover `<vault>/.obsidian/plugins/` and load only manifests that opt into
 * isolated execution. Plugins without `sandbox: true` are left untouched for
 * the in-process compatibility loader.
 */
export async function loadSandboxedObsidianPlugins(
  app: Omit<AppHandle, "ui"> & { plugins: PluginManager },
  vault: Vault,
  options: SandboxDiscoveryOptions = {},
): Promise<readonly ObsidianPluginReport[]> {
  if (pluginSafeMode.get()) return [];
  const plugins = app.plugins;
  unloadSandboxedObsidianPlugins(plugins);
  let sources: ObsidianPluginSource[] = [];
  try {
    sources = await vault.adapter.listObsidianPlugins();
  } catch (err) {
    console.error("[obsidian-sandbox] failed to list obsidian plugins", err);
  }
  const allowed = options.pluginIds ? new Set(options.pluginIds) : null;
  const enabledIds = await readEnabledIds(vault);
  const report: ObsidianPluginReport[] = [];
  for (const source of sources) {
    let raw: RawManifest;
    try {
      raw = JSON.parse(source.manifestJson) as RawManifest;
    } catch {
      continue;
    }
    if (raw.sandbox !== true) continue;
    if (allowed && !allowed.has(source.dir) && !allowed.has(String(raw.id))) continue;
    report.push(await loadSandboxedObsidianPlugin(app, vault, source, { enabledIds }));
  }
  return report;
}

/**
 * Install the composed phase 3 bridges on `PluginManager`'s isolated external
 * file path (`.geode/plugins/*.js` with `sandbox: true`). Untrusted messages
 * stay silent; only observable denials and protocol rejections are recorded.
 */
export function installPhase3SandboxBridgeDefaults(
  app: Omit<AppHandle, "ui"> & { plugins: PluginManager },
  plugins: PluginManager = app.plugins,
): void {
  plugins.setSandboxBridgeOptionsFactory((record) => {
    const id = record.plugin.id;
    const declaredPermissions = record.normalizedPermissions ?? record.plugin.permissions ?? [];
    const composed = composePhase3SandboxBridges({
      app,
      pluginId: id,
      declaredPermissions,
      getRevokedPermissions: () => plugins.getRevokedPermissions(id),
      channel: bridgeChannelToken(),
      onDenied: (err) => recordIssue(id, `capability denied: ${err.message}`),
      onError: (err, handleId) => recordIssue(id, `ui handle ${handleId}: ${err.message}`),
    });
    // Phase 2 six callbacks live in PluginManager.startSandbox and are merged
    // with these bridge services by loadSandboxedExternal.
    const { services, ...hostOptions } = composed;
    return {
      ...hostOptions,
      channel: composed.uiChannel,
      services: {
        requestUrl: services.requestUrl,
        clipboardWriteText: services.clipboardWriteText,
        writeBridge: services.writeBridge,
        uiBridge: services.uiBridge,
        disposeBridges: services.disposeBridges,
      },
    };
  });
}
