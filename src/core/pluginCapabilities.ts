import type { PluginSource } from "./plugins";
import { PLUGIN_PERMISSIONS, type PluginPermission } from "./pluginPermissions";

/**
 * ADR-0008: the plugin capability seam — from a plugin record derive its
 * effective capability set, and answer "may this plugin touch this capability?"
 * at a single testable choke point.
 *
 * Trust tiers (see the ADR threat model):
 *
 * - `builtin`: compiled into the app bundle. Trusted at build time; legacy
 *   surface, every capability stays available.
 * - `obsidian`: Obsidian community plugins run through the compatibility shim.
 *   Legacy tier for this slice: the shim already has its own format-contract
 *   write gate (`src/compat/obsidian/write-gate.ts`), so the capability seam
 *   does not additionally restrict this source.
 * - `external`: `.geode/plugins/*.js` scripts evaluated by `new Function`.
 *   Unsandboxed by design; the seam enforces the declared-only policy:
 *   capabilities not declared in the manifest are refused at the entry point.
 *
 * This slice enforces only the sanctioned AppHandle surface. Like the compat
 * write gate, it is NOT a real sandbox: an external script can still reach
 * globals (e.g. `fetch`, `XMLHttpRequest`) directly. The seam covers the
 * handle the manager hands over, so declared/untrusted capability use is
 * observable and blockable on that surface.
 */

/** A plugin subject the gate can evaluate: identity, source, declared permissions. */
export interface CapabilitySubject {
  id: string;
  source: PluginSource;
  permissions?: readonly PluginPermission[];
}

/** Legacy sources keep the full AppHandle surface unchanged (ADR-0008 边界). */
export function isLegacySource(source: PluginSource): boolean {
  return source === "builtin" || source === "obsidian";
}

/**
 * Derive the effective capability set for a record.
 *
 * - Legacy tier (`builtin`, `obsidian`): all recognized permissions.
 * - External tier: only declared permissions that are recognized. The
 *   parser already drops unknown entries, but the intersection is defensive:
 *   a raw script that smuggles an unrecognized string into `permissions` does
 *   not gain a capability by it.
 */
export function deriveEffectivePermissions(
  source: PluginSource,
  declared: readonly PluginPermission[] | undefined,
): ReadonlySet<PluginPermission> {
  if (isLegacySource(source)) return new Set(PLUGIN_PERMISSIONS);
  const known = new Set<string>(PLUGIN_PERMISSIONS);
  // Defensive: an external script can hand over a non-iterable shape; the
  // manager normalizes through the parser before this point, but the gate must
  // never throw a generic TypeError on a malformed value.
  const declaredList = Array.isArray(declared) ? declared : [];
  const allowed = new Set<PluginPermission>();
  for (const permission of declaredList) {
    if (known.has(permission)) allowed.add(permission);
  }
  return allowed;
}

/** Whether the subject may touch `permission` at the seam. */
export function isCapabilityAllowed(
  source: PluginSource,
  declared: readonly PluginPermission[] | undefined,
  permission: PluginPermission,
): boolean {
  return deriveEffectivePermissions(source, declared).has(permission);
}

/**
 * Thrown when a plugin crosses the capability seam without a declared
 * permission. Carries the plugin id, source and the refused capability so the
 * manager can record an observable issue rather than silently swallowing it.
 */
export class CapabilityDeniedError extends Error {
  readonly pluginId: string;
  readonly source: PluginSource;
  readonly permission: PluginPermission;

  constructor(pluginId: string, source: PluginSource, permission: PluginPermission) {
    super(`[plugins] plugin "${pluginId}" (${source}) denied capability "${permission}"`);
    this.name = "CapabilityDeniedError";
    this.pluginId = pluginId;
    this.source = source;
    this.permission = permission;
  }
}

/** A per-plugin gate: the manager creates one per record and hands it to the
 *  wrapped handle. `check` throws `CapabilityDeniedError` unless the capability
 *  is in the effective set; `onDenied` runs before the throw so the manager
 *  can record the denial as an observable issue. */
export interface CapabilityGate {
  /** The effective capability set for the subject. */
  readonly effective: ReadonlySet<PluginPermission>;
  /** Assert the subject may touch `permission`; throws otherwise. */
  check(permission: PluginPermission): void;
}

/** Build a gate over a subject. The gate is pure apart from the optional
 *  `onDenied` side effect supplied by the manager. */
export function createCapabilityGate(
  subject: CapabilitySubject,
  onDenied?: (err: CapabilityDeniedError) => void,
): CapabilityGate {
  const effective = deriveEffectivePermissions(subject.source, subject.permissions ?? []);
  return {
    effective,
    check(permission) {
      if (!effective.has(permission)) {
        const err = new CapabilityDeniedError(subject.id, subject.source, permission);
        onDenied?.(err);
        throw err;
      }
    },
  };
}
