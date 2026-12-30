import type { I18nKey } from "@core/i18n";
import { CORE_PLUGIN_ROWS, builtinDefaultEnabledMap, type CorePluginRowDef } from "./corePluginRows";

/**
 * Compiled-in bundle descriptors and profile resolution.
 *
 * Bundle membership is derived from CORE_PLUGIN_ROWS so row defaults, the
 * settings catalog, and bundle defaults cannot drift apart. `requires` is
 * recorded and displayed only: nothing is resolved or cascaded from it.
 */
export type BundleId = "default" | "power-user" | "obsidian-compat";
export type BundleRole = "essential" | "optional";

export interface BundleMember {
  readonly id: string;
  readonly defaultEnabled: boolean;
  readonly role: BundleRole;
}

export interface BundleDescriptor {
  readonly id: BundleId;
  readonly version: string;
  readonly kind: "builtin";
  readonly titleKey: I18nKey;
  readonly descKey: I18nKey;
  /** Declared for display only; never auto-enables or disables anything. */
  readonly requires: readonly string[];
  readonly members: readonly BundleMember[];
}

export interface PluginProfile {
  /** `null` inherits from the upper scope; `[]` is an explicit empty selection. */
  readonly bundles: readonly BundleId[] | null;
  /** Row-id → explicit enabled flag; overrides bundle and global defaults. */
  readonly overrides: Readonly<Record<string, boolean>>;
}

export interface PluginProfileStore {
  readonly global: PluginProfile;
  /** Keyed by vault root, matching the existing external-plugin trust table. */
  readonly vaults: Readonly<Record<string, PluginProfile>>;
  /** One-time migration marker for the legacy builtin enabled flags. */
  readonly migrated?: boolean;
}

export interface ResolvedProfile {
  readonly bundles: readonly BundleId[];
  readonly requires: readonly string[];
  readonly overrides: Readonly<Record<string, boolean>>;
  /** Row-id → effective default after bundle defaults and profile overrides. */
  readonly defaults: Readonly<Record<string, boolean>>;
}

export const PROFILE_STORAGE_KEY = "geode.pluginProfiles.v1";
const ENABLED_KEY = "geode.plugins.enabled.v1";
export const BUNDLE_IDS: readonly BundleId[] = ["default", "power-user", "obsidian-compat"];
const DEFAULT_BUNDLES: readonly BundleId[] = ["default"];
export const DEFAULT_PROFILE: PluginProfile = { bundles: DEFAULT_BUNDLES, overrides: {} };

function rowIds(row: CorePluginRowDef): string[] {
  return [row.id, ...(row.pluginId ? [row.pluginId] : []), ...(row.resetPluginIds ?? [])];
}

function toMember(row: CorePluginRowDef): BundleMember {
  return {
    id: row.id,
    defaultEnabled: row.defaultEnabled,
    role: row.pluginId ? "essential" : "optional",
  };
}

/** Single source of truth for the three bundle groups (27 / 5 / 3 rows). */
export const PLUGIN_BUNDLES: readonly BundleDescriptor[] = [
  {
    id: "default",
    version: "1.0.0",
    kind: "builtin",
    titleKey: "settings.bundle.default",
    descKey: "settings.bundle.defaultDesc",
    requires: ["kernel"],
    members: CORE_PLUGIN_ROWS.filter((row) => row.defaultEnabled).map(toMember),
  },
  {
    id: "power-user",
    version: "1.0.0",
    kind: "builtin",
    titleKey: "settings.bundle.powerUser",
    descKey: "settings.bundle.powerUserDesc",
    requires: ["kernel", "default"],
    members: CORE_PLUGIN_ROWS.filter((row) => !row.defaultEnabled && row.pluginId).map(toMember),
  },
  {
    id: "obsidian-compat",
    version: "1.0.0",
    kind: "builtin",
    titleKey: "settings.bundle.obsidianCompat",
    descKey: "settings.bundle.obsidianCompatDesc",
    requires: ["kernel"],
    members: CORE_PLUGIN_ROWS.filter((row) => !row.defaultEnabled && !row.pluginId).map(toMember),
  },
];

export function getBundle(id: BundleId): BundleDescriptor | undefined {
  return PLUGIN_BUNDLES.find((bundle) => bundle.id === id);
}

export function bundleForRow(rowId: string): BundleId | undefined {
  return PLUGIN_BUNDLES.find((bundle) => bundle.members.some((m) => m.id === rowId))?.id;
}

function isBundleId(value: unknown): value is BundleId {
  return typeof value === "string" && (BUNDLE_IDS as readonly string[]).includes(value);
}

function isBundleList(
  value: readonly BundleId[] | null | undefined,
): value is readonly BundleId[] {
  return value !== null && value !== undefined;
}

function sanitizeProfile(value: unknown): PluginProfile | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const bundles = Array.isArray(raw.bundles)
    ? [...new Set(raw.bundles.filter(isBundleId))]
    : null;
  const overrides: Record<string, boolean> = {};
  if (typeof raw.overrides === "object" && raw.overrides !== null && !Array.isArray(raw.overrides)) {
    for (const [id, enabled] of Object.entries(raw.overrides as Record<string, unknown>)) {
      if (Object.hasOwn(raw.overrides, id) && typeof enabled === "boolean") overrides[id] = enabled;
    }
  }
  return { bundles, overrides };
}

function readRawProfileStore(): PluginProfileStore {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { global: DEFAULT_PROFILE, vaults: {} };
    }
    const raw = parsed as Record<string, unknown>;
    const global = sanitizeProfile(raw.global) ?? DEFAULT_PROFILE;
    const vaults: Record<string, PluginProfile> = Object.create(null);
    if (typeof raw.vaults === "object" && raw.vaults !== null && !Array.isArray(raw.vaults)) {
      for (const [root, value] of Object.entries(raw.vaults as Record<string, unknown>)) {
        if (!Object.hasOwn(raw.vaults, root)) continue;
        const profile = sanitizeProfile(value);
        if (profile && (profile.bundles !== null || Object.keys(profile.overrides).length > 0)) {
          vaults[root] = profile;
        }
      }
    }
    return {
      global,
      vaults,
      migrated: raw.migrated === true,
    };
  } catch {
    return { global: DEFAULT_PROFILE, vaults: {} };
  }
}

/** Existing enabled flags are explicit per-plugin toggles (shared by external/obsidian layers). */
export function readLegacyEnabledFlags(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [id, enabled] of Object.entries(parsed as Record<string, unknown>)) {
      if (Object.hasOwn(parsed, id) && typeof enabled === "boolean") out[id] = enabled;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Read the profile store, migrating explicit builtin toggles from the legacy
 * global key once (when no profile store exists yet). External / Obsidian
 * entries stay in the legacy key untouched.
 */
export function readProfileStore(): PluginProfileStore {
  const store = readRawProfileStore();
  if (store.migrated || localStorage.getItem(PROFILE_STORAGE_KEY) !== null) return store;

  const legacy = readLegacyEnabledFlags();
  const builtinIds = new Set(Object.keys(builtinDefaultEnabledMap()));
  const hasBuiltinFlags = Object.keys(legacy).some((id) => builtinIds.has(id));
  if (!hasBuiltinFlags) return store;

  // A persisted snapshot repeats every default; only deviations from the row
  // defaults are explicit user preferences worth migrating.
  const overrides: Record<string, boolean> = {};
  for (const row of CORE_PLUGIN_ROWS) {
    const flag = rowIds(row).map((id) => legacy[id]).find((value) => value !== undefined);
    if (flag !== undefined && flag !== row.defaultEnabled) overrides[row.id] = flag;
  }
  const next: PluginProfileStore = {
    ...store,
    global: { ...store.global, overrides: { ...overrides, ...store.global.overrides } },
    migrated: true,
  };
  writeProfileStore(next);
  return next;
}

export function writeProfileStore(store: PluginProfileStore): void {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify({ ...store, migrated: true }));
  } catch {
    /* storage unavailable — profiles stay session-local */
  }
}

export function setGlobalProfile(profile: PluginProfile): void {
  const store = readProfileStore();
  writeProfileStore({ ...store, global: profile });
}

export function setGlobalOverride(rowId: string, enabled: boolean): void {
  const store = readProfileStore();
  setGlobalProfile({ ...store.global, overrides: { ...store.global.overrides, [rowId]: enabled } });
}

/** Write only the given vault's slot; global template and other vaults are untouched. */
export function setVaultProfile(vaultRoot: string, profile: PluginProfile): void {
  const store = readProfileStore();
  const vaults = Object.create(null) as Record<string, PluginProfile>;
  for (const [root, value] of Object.entries(store.vaults)) {
    if (Object.hasOwn(store.vaults, root)) vaults[root] = value;
  }
  vaults[vaultRoot] = profile;
  writeProfileStore({ ...store, vaults });
}

export function setVaultOverride(vaultRoot: string, rowId: string, enabled: boolean): void {
  const store = readProfileStore();
  const existing = Object.hasOwn(store.vaults, vaultRoot)
    ? store.vaults[vaultRoot]
    : { bundles: null, overrides: {} };
  setVaultProfile(vaultRoot, {
    ...existing,
    overrides: { ...existing.overrides, [rowId]: enabled },
  });
}

/** Remove a vault's local profile so it inherits the global template again. */
export function clearVaultProfile(vaultRoot: string): void {
  const store = readProfileStore();
  const vaults = Object.create(null) as Record<string, PluginProfile>;
  for (const [root, value] of Object.entries(store.vaults)) {
    if (Object.hasOwn(store.vaults, root) && root !== vaultRoot) vaults[root] = value;
  }
  writeProfileStore({ ...store, vaults });
}

/** Resolve a vault's effective bundle selection, requires list and defaults. */
export function resolveProfile(
  vaultRoot: string,
  store: PluginProfileStore = readProfileStore(),
): ResolvedProfile {
  const vault = Object.hasOwn(store.vaults, vaultRoot) ? store.vaults[vaultRoot] : undefined;
  const vaultBundles = vault?.bundles;
  const globalBundles = store.global.bundles;
  const bundles = isBundleList(vaultBundles)
    ? vaultBundles
    : isBundleList(globalBundles)
      ? globalBundles
      : DEFAULT_BUNDLES;
  const defaults: Record<string, boolean> = {};
  for (const id of bundles) {
    const bundle = getBundle(id);
    if (!bundle) continue;
    for (const member of bundle.members) defaults[member.id] = member.defaultEnabled;
  }
  const overrides = { ...store.global.overrides, ...(vault?.overrides ?? {}) };
  const rowIdsSet = new Set(CORE_PLUGIN_ROWS.map((row) => row.id));
  for (const [rowId, enabled] of Object.entries(overrides)) {
    if (Object.hasOwn(defaults, rowId) || rowIdsSet.has(rowId)) defaults[rowId] = enabled;
  }
  const requires = [...new Set(bundles.flatMap((id) => [...(getBundle(id)?.requires ?? [])]))];
  return { bundles, requires, overrides, defaults };
}

/**
 * Resolve the enabled state of every compiled-in plugin id for a vault.
 * Precedence (high → low): vault overrides → global overrides → selected
 * bundle defaults → off. Rows outside the selected bundles are off, so
 * unchecking a bundle actually turns its members off.
 */
export function resolveBuiltinStates(
  vaultRoot: string,
  store: PluginProfileStore = readProfileStore(),
): Record<string, boolean> {
  const resolved = resolveProfile(vaultRoot, store);
  const states: Record<string, boolean> = {};
  for (const row of CORE_PLUGIN_ROWS) {
    const enabled = resolved.defaults[row.id] ?? false;
    for (const id of rowIds(row)) states[id] = enabled;
  }
  return states;
}

/**
 * Serialize profile applications across rapid vault switches: a monotonically
 * increasing sequence ensures only the latest requested state is applied.
 */
export function createSerializedProfileApplier(
  apply: (states: Record<string, boolean>) => Promise<void>,
): (states: Record<string, boolean>) => Promise<void> {
  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  return (states) => {
    const current = ++seq;
    queue = queue
      .then(async () => {
        if (current === seq) await apply(states);
      })
      .catch((err) => {
        console.error("[profiles] failed to apply plugin profile", err);
      });
    return queue;
  };
}
