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
  readonly bundles: readonly BundleId[];
  /** Row-id → explicit enabled flag; overrides bundle and global defaults. */
  readonly overrides: Readonly<Record<string, boolean>>;
}

export interface PluginProfileStore {
  readonly global: PluginProfile;
  /** Keyed by vault root, matching the existing external-plugin trust table. */
  readonly vaults: Readonly<Record<string, PluginProfile>>;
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
export const DEFAULT_PROFILE: PluginProfile = { bundles: ["default"], overrides: {} };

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

function sanitizeProfile(value: unknown): PluginProfile | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const bundles = Array.isArray(raw.bundles) ? raw.bundles.filter(isBundleId) : [];
  const overrides: Record<string, boolean> = {};
  if (typeof raw.overrides === "object" && raw.overrides !== null && !Array.isArray(raw.overrides)) {
    for (const [id, enabled] of Object.entries(raw.overrides as Record<string, unknown>)) {
      if (typeof enabled === "boolean") overrides[id] = enabled;
    }
  }
  return { bundles: [...new Set(bundles)], overrides };
}

export function readProfileStore(): PluginProfileStore {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { global: DEFAULT_PROFILE, vaults: {} };
    }
    const raw = parsed as Record<string, unknown>;
    const global = sanitizeProfile(raw.global) ?? DEFAULT_PROFILE;
    const vaults: Record<string, PluginProfile> = {};
    if (typeof raw.vaults === "object" && raw.vaults !== null && !Array.isArray(raw.vaults)) {
      for (const [root, value] of Object.entries(raw.vaults as Record<string, unknown>)) {
        const profile = sanitizeProfile(value);
        if (profile && (profile.bundles.length > 0 || Object.keys(profile.overrides).length > 0)) {
          vaults[root] = profile;
        }
      }
    }
    return { global, vaults };
  } catch {
    return { global: DEFAULT_PROFILE, vaults: {} };
  }
}

export function writeProfileStore(store: PluginProfileStore): void {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(store));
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
  writeProfileStore({
    ...store,
    vaults: { ...store.vaults, [vaultRoot]: profile },
  });
}

export function setVaultOverride(vaultRoot: string, rowId: string, enabled: boolean): void {
  const store = readProfileStore();
  const existing = store.vaults[vaultRoot] ?? { bundles: [], overrides: {} };
  setVaultProfile(vaultRoot, {
    ...existing,
    overrides: { ...existing.overrides, [rowId]: enabled },
  });
}

/** Remove a vault's local profile so it inherits the global template again. */
export function clearVaultProfile(vaultRoot: string): void {
  const store = readProfileStore();
  const vaults = { ...store.vaults };
  delete vaults[vaultRoot];
  writeProfileStore({ ...store, vaults });
}

/** Existing enabled flags are explicit per-plugin toggles (global scope). */
export function readLegacyEnabledFlags(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [id, enabled] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof enabled === "boolean") out[id] = enabled;
    }
    return out;
  } catch {
    return {};
  }
}

/** Resolve a vault's effective bundle selection, requires list and defaults. */
export function resolveProfile(
  vaultRoot: string,
  store: PluginProfileStore = readProfileStore(),
): ResolvedProfile {
  const vault = store.vaults[vaultRoot];
  const bundles =
    vault && vault.bundles.length > 0
      ? vault.bundles
      : store.global.bundles.length > 0
        ? store.global.bundles
        : DEFAULT_PROFILE.bundles;
  const defaults: Record<string, boolean> = {};
  for (const id of bundles) {
    const bundle = getBundle(id);
    if (!bundle) continue;
    for (const member of bundle.members) defaults[member.id] = member.defaultEnabled;
  }
  const overrides = { ...store.global.overrides, ...(vault?.overrides ?? {}) };
  for (const [rowId, enabled] of Object.entries(overrides)) {
    if (rowId in defaults) defaults[rowId] = enabled;
  }
  const requires = [...new Set(bundles.flatMap((id) => [...(getBundle(id)?.requires ?? [])]))];
  return { bundles, requires, overrides, defaults };
}

/**
 * Resolve the enabled state of every compiled-in plugin id for a vault.
 * Precedence (high → low): vault overrides → existing global per-plugin toggles
 * → global overrides → selected bundle defaults → row defaults.
 */
export function resolveBuiltinStates(
  vaultRoot: string,
  store: PluginProfileStore = readProfileStore(),
): Record<string, boolean> {
  const resolved = resolveProfile(vaultRoot, store);
  const states = builtinDefaultEnabledMap();
  for (const row of CORE_PLUGIN_ROWS) {
    const fromBundle = resolved.defaults[row.id];
    if (fromBundle !== undefined) {
      for (const id of rowIds(row)) states[id] = fromBundle;
    }
  }
  const legacy = readLegacyEnabledFlags();
  const overriddenRows = new Set(Object.keys(resolved.overrides));
  for (const row of CORE_PLUGIN_ROWS) {
    if (overriddenRows.has(row.id)) continue;
    for (const id of rowIds(row)) {
      if (legacy[id] !== undefined) states[id] = legacy[id];
    }
  }
  return states;
}
