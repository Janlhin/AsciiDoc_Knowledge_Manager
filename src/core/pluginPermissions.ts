/**
 * A10: manifest `permissions` declaration parsing.
 *
 * This slice records and parses declared permissions. Runtime enforcement
 * lives in `src/core/pluginCapabilities.ts` (ADR-0008): external plugins are
 * restricted to the permissions declared here at the sanctioned AppHandle
 * surface; built-in and Obsidian-compat plugins stay on the legacy unrestricted
 * tier. The four values below are the only recognized ones; anything else is
 * dropped and reported as an issue rather than silently swallowed.
 *
 * NOTE: these declarations are still what the first-load consent dialog shows
 * the user; the capability seam enforces them on the handle handed over.
 * Issue #403 adds a user override layer on top: `REVOCABLE_PLUGIN_PERMISSIONS`
 * can be revoked per external plugin at runtime (stored on the consent record);
 * revoking only narrows the declared set and never grants a capability.
 */

/** A declared capability the plugin asks for. */
export type PluginPermission = "vault.read" | "vault.write" | "network" | "clipboard";

/** The recognized permission values, in canonical order. */
export const PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  "vault.read",
  "vault.write",
  "network",
  "clipboard",
];

/**
 * Issue #403: capabilities the user may revoke per external plugin (the
 * runtime downgrade layer). `vault.read` is not revocable in this slice.
 */
export type RevocablePluginPermission = "network" | "clipboard" | "vault.write";

/** Revocable capabilities in canonical display order. */
export const REVOCABLE_PLUGIN_PERMISSIONS: readonly RevocablePluginPermission[] = [
  "network",
  "clipboard",
  "vault.write",
];

const PERMISSION_SET = new Set<string>(PLUGIN_PERMISSIONS);
const REVOCABLE_SET = new Set<string>(REVOCABLE_PLUGIN_PERMISSIONS);

/** Whether `value` is a capability the user may revoke. */
export function isRevocablePermission(value: unknown): value is RevocablePluginPermission {
  return typeof value === "string" && REVOCABLE_SET.has(value);
}

/**
 * Normalize a stored / raw revocation list: keep only recognized revocable
 * capabilities, de-duplicate, drop everything else and return canonical order.
 */
export function normalizeRevokedPermissions(raw: unknown): RevocablePluginPermission[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<RevocablePluginPermission>();
  for (const item of raw) {
    if (isRevocablePermission(item)) seen.add(item);
  }
  return REVOCABLE_PLUGIN_PERMISSIONS.filter((permission) => seen.has(permission));
}

/** A non-fatal validation finding on the manifest. */
export interface PluginPermissionIssue {
  /** The offending raw value, preserved for the loader's report/message. */
  value: unknown;
  /** Human-readable validation note (diagnostic text, not UI copy). */
  message: string;
}

/** Parsed manifest permissions. */
export interface ParsedPluginPermissions {
  /** De-duplicated, normalized list; `[]` when the manifest omits the field. */
  permissions: PluginPermission[];
  /** Dropped / malformed entries that were rejected but must not be hidden. */
  issues: PluginPermissionIssue[];
}

/**
 * Parse a manifest's `permissions` field.
 *
 * Accepts anything as input (defensive against user/community manifests):
 *  - omitted / null / non-object manifest  → `{ permissions: [], issues: [] }`;
 *  - `permissions` present but not an array → one issue, empty list;
 *  - array items that are unknown strings or non-strings are dropped with an
 *    issue; valid duplicates are de-duplicated (first occurrence wins).
 */
export function parsePluginPermissions(manifest: unknown): ParsedPluginPermissions {
  if (manifest === null || typeof manifest !== "object") {
    return { permissions: [], issues: [] };
  }
  const raw = (manifest as Record<string, unknown>)["permissions"];
  if (raw === undefined) {
    return { permissions: [], issues: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      permissions: [],
      issues: [{ value: raw, message: "manifest `permissions` must be an array" }],
    };
  }
  const permissions: PluginPermission[] = [];
  const seen = new Set<string>();
  const issues: PluginPermissionIssue[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !PERMISSION_SET.has(item)) {
      issues.push({ value: item, message: `unknown plugin permission: ${String(item)}` });
      continue;
    }
    if (seen.has(item)) continue;
    seen.add(item);
    permissions.push(item as PluginPermission);
  }
  return { permissions, issues };
}
