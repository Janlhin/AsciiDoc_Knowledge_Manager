/**
 * Phase 3 composition of the four isolated iframe bridges.
 *
 * This is the single assembly point that merges the read-only/command core,
 * the single-file write bridge, the network/clipboard bridge and the
 * structured UI handle bridge into one `SandboxCoreServices` bundle and one
 * method→capability table. Core never imports from `src/compat`; the bridge
 * maps and narrow services are injected into `SandboxHost` through options.
 *
 * All four bridges share the `geode.call("ready")` capability probe, reject
 * undeclared capabilities on the host before any backend call, and normalize
 * errors so envelope `{ name, message }` and structured
 * `{ ok: false, code, message }` never disagree.
 */
import {
  SANDBOX_METHOD_CAPABILITIES,
  sandboxIdPrefix,
  type SandboxCoreServices,
  type SandboxEnvelope,
  type SandboxHost,
} from "@core/pluginSandbox";
import { parsePluginPermissions, type PluginPermission } from "@core/pluginPermissions";
import { Store } from "@core/store";
import {
  createSandboxWriteDispatcher,
  createSandboxWriteServices,
  SANDBOX_WRITE_METHOD_CAPABILITIES,
  type SandboxWriteApp,
} from "./sandboxWriteBridge";
import {
  createSandboxNetworkServices,
  hasCompleteSandboxNetworkCapabilityMapping,
  SANDBOX_NETWORK_CAPABILITIES,
  type SandboxNetworkApp,
  type SandboxNetworkServices,
} from "./sandboxNetworkBridge";
import {
  createSandboxUiServices,
  SANDBOX_UI_MESSAGE_TYPE,
  SANDBOX_UI_METHOD_CAPABILITIES,
  type SandboxUiDescription,
  type SandboxUiEnvelope,
  type SandboxUiHandleKind,
  type SandboxUiRenderSink,
  type SandboxUiServices,
} from "./sandboxUiBridge";
import { buildPhase3GuestBridgeBootstrap } from "./sandboxGuestBridgeBootstrap";

/** Manifest permissions understood by the composed phase 3 bridges. */
export const SANDBOX_PHASE3_SUPPORTED_PERMISSIONS: readonly PluginPermission[] = Object.freeze([
  "vault.read",
  "vault.write",
  "network",
  "clipboard",
]);

/** Plain-data record of host-rendered structured UI contributions (no DOM handles). */
export interface SandboxStructuredUiContribution {
  readonly pluginId: string;
  readonly id: string;
  readonly kind: Exclude<SandboxUiHandleKind, "status-bar" | "timer">;
  readonly description: SandboxUiDescription;
}

export const sandboxStructuredUiContributions = new Store<readonly SandboxStructuredUiContribution[]>([]);

/** Merge own method→capability entries from core and all three bridge maps. */
export const SANDBOX_PHASE3_METHOD_CAPABILITIES: Readonly<
  Record<string, PluginPermission | null>
> = (() => {
  const merged: Record<string, PluginPermission | null> = Object.create(null);
  const maps: ReadonlyArray<Readonly<Record<string, PluginPermission | null>>> = [
    SANDBOX_METHOD_CAPABILITIES,
    SANDBOX_WRITE_METHOD_CAPABILITIES,
    SANDBOX_NETWORK_CAPABILITIES,
    SANDBOX_UI_METHOD_CAPABILITIES,
  ];
  for (const map of maps) {
    for (const key of Object.keys(map)) {
      if (Object.hasOwn(map, key)) merged[key] = map[key];
    }
  }
  return Object.freeze(merged);
})();

/** Verify the composed method table covers both network and UI bridge methods. */
export function hasCompleteSandboxPhase3CapabilityMapping(): boolean {
  return hasCompleteSandboxNetworkCapabilityMapping() &&
    Object.keys(SANDBOX_UI_METHOD_CAPABILITIES).every((method) =>
      Object.hasOwn(SANDBOX_PHASE3_METHOD_CAPABILITIES, method)) &&
    Object.keys(SANDBOX_WRITE_METHOD_CAPABILITIES).every((method) =>
      Object.hasOwn(SANDBOX_PHASE3_METHOD_CAPABILITIES, method));
}

/** Intersect a manifest declaration with the supported phase 3 capability set. */
export function resolvePhase3Permissions(manifest: object): PluginPermission[] {
  return parsePluginPermissions(manifest).permissions.filter((p) =>
    (SANDBOX_PHASE3_SUPPORTED_PERMISSIONS as readonly string[]).includes(p));
}

/**
 * Decide whether a community plugin should run in the isolated iframe by
 * default. Plugins declaring supported capabilities (or explicitly opting in)
 * use the sandbox; plugins with no supported declaration or an explicit
 * `sandbox: false` opt-out stay on the legacy in-process path.
 */
export function shouldUseSandboxByDefault(
  manifest: object,
  inProcessFallbackIds: ReadonlySet<string> = new Set(),
): boolean {
  const raw = manifest as { id?: unknown; sandbox?: unknown };
  if (typeof raw.id === "string" && inProcessFallbackIds.has(raw.id)) return false;
  if (raw.sandbox === false) return false;
  if (raw.sandbox === true) return true;
  return resolvePhase3Permissions(manifest).length > 0;
}

export interface Phase3CompositionOptions {
  app: SandboxWriteApp & SandboxNetworkApp;
  pluginId: string;
  declaredPermissions: readonly PluginPermission[];
  /** #403: lazily-read user revocations (runtime downgrade); none when omitted. */
  getRevokedPermissions?: () => readonly PluginPermission[];
  /** Phase 2 six callbacks (commands, status bar, file list, events). */
  coreServices?: Partial<SandboxCoreServices>;
  /** Unique channel token for UI timer fire/result envelopes. */
  channel: string;
  onDenied?: (err: Error) => void;
  onError?: (error: Error, handleId: string) => void;
  renderUi?: SandboxUiRenderSink;
}

export interface Phase3SandboxComposition {
  readonly services: SandboxCoreServices;
  readonly methodCapabilities: typeof SANDBOX_PHASE3_METHOD_CAPABILITIES;
  readonly uiMessageType: typeof SANDBOX_UI_MESSAGE_TYPE;
  readonly uiChannel: string;
  readonly uiServices: SandboxUiServices;
  readonly networkServices: SandboxNetworkServices;
  /** Call once the `SandboxHost` instance exists to wire UI timer events. */
  attachHost(host: SandboxHost): void;
  disposeHooks: ReadonlyArray<() => void>;
  guestBridgeBootstrap: string;
}

const defaultRenderUi: SandboxUiRenderSink = (scopedId, kind, description) => {
  const pluginId = scopedId.startsWith("sandbox:") ? decodeURIComponent(scopedId.split(":")[1] ?? "") : scopedId;
  sandboxStructuredUiContributions.update((list) => [
    ...list,
    { pluginId, id: scopedId, kind, description },
  ]);
  return () => {
    sandboxStructuredUiContributions.update((list) => list.filter((entry) => entry.id !== scopedId));
  };
};

/** Assemble the four bridges and the phase 2 callbacks into one services bundle. */
export function composePhase3SandboxBridges(options: Phase3CompositionOptions): Phase3SandboxComposition {
  const writeServices = createSandboxWriteServices(options.app);
  const writeDispatcher = createSandboxWriteDispatcher({
    pluginId: options.pluginId,
    declaredPermissions: options.declaredPermissions,
    getRevokedPermissions: options.getRevokedPermissions,
    services: writeServices,
    onDenied: options.onDenied,
  });
  const writeBridge: Record<string, (params: unknown) => Promise<unknown>> = Object.create(null);
  for (const method of Object.keys(SANDBOX_WRITE_METHOD_CAPABILITIES)) {
    if (!Object.hasOwn(SANDBOX_WRITE_METHOD_CAPABILITIES, method)) continue;
    writeBridge[method] = (params) => writeDispatcher.handle(method, params);
  }

  const networkServices = createSandboxNetworkServices(options.app);
  const uiChannel = `${sandboxIdPrefix(options.pluginId)}ui:${options.channel}`;
  const uiOptions = {
    pluginId: options.pluginId,
    channel: uiChannel,
    setStatusBarItem: options.coreServices?.setStatusBarItem,
    removeStatusBarItem: options.coreServices?.removeStatusBarItem,
    renderUi: options.renderUi ?? defaultRenderUi,
    postToGuest: undefined as ((envelope: SandboxUiEnvelope) => void) | undefined,
    onError: options.onError,
  };
  const uiServices = createSandboxUiServices(uiOptions);

  const services: SandboxCoreServices = {
    readVaultFile: (path) => options.app.vault.read(path),
    writeVaultFile: (path, content) => options.app.vault.modify(path, content),
    requestUrl: networkServices.requestUrl,
    clipboardWriteText: networkServices.clipboardWriteText,
    ...options.coreServices,
    writeBridge,
    uiBridge: {
      handleRequest: (method, params) => uiServices.handleRequest(method, params),
      notifyTimerResult: (fireId, ok, error) => uiServices.notifyTimerResult(fireId, ok, error),
      disposeAll: () => uiServices.disposeAll(),
    },
    disposeBridges: () => {
      networkServices.dispose();
      uiServices.disposeAll();
    },
  };

  const initialRevoked = new Set(options.getRevokedPermissions?.() ?? []);
  const compose: Phase3SandboxComposition = {
    services,
    methodCapabilities: SANDBOX_PHASE3_METHOD_CAPABILITIES,
    uiMessageType: SANDBOX_UI_MESSAGE_TYPE,
    uiChannel,
    uiServices,
    networkServices,
    attachHost: (host) => {
      uiOptions.postToGuest = (envelope) => host.postToGuestUi(envelope);
    },
    disposeHooks: [
      () => networkServices.dispose(),
      () => uiServices.disposeAll(),
    ],
    guestBridgeBootstrap: buildPhase3GuestBridgeBootstrap({
      uiChannel,
      effectivePermissions: options.declaredPermissions.filter(
        (permission) => !initialRevoked.has(permission),
      ),
    }),
  };
  return Object.freeze(compose);
}

/** Handle a structured UI timer-result envelope after host authentication. */
export function handlePhase3UiEnvelope(
  uiServices: SandboxUiServices,
  envelope: SandboxEnvelope,
): void {
  if (envelope.direction !== "response" || envelope.method !== "ui.timer.result") return;
  uiServices.notifyTimerResult(
    envelope.id,
    envelope.ok === true,
    envelope.error ? { name: envelope.error.name, message: envelope.error.message } : undefined,
  );
}
