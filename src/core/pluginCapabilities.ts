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

/** Why a capability call was refused at the seam (#403). */
export type CapabilityDenialReason = "undeclared" | "revoked";

/**
 * A plugin subject the gate can evaluate: identity, source, declared
 * permissions and the user-revoked override layer.
 */
export interface CapabilitySubject {
  id: string;
  source: PluginSource;
  permissions?: readonly PluginPermission[];
  /**
   * #403 runtime downgrade layer: capabilities the user revoked for this
   * plugin. A plain snapshot is applied as-is; a function is re-read on every
   * check so a revocation takes effect without reloading the plugin. A throwing
   * function is treated as revoking every recognized capability (fail-closed)
   * so a broken override source can only narrow access. Legacy tiers ignore it.
   */
  revoked?: readonly PluginPermission[] | (() => readonly PluginPermission[] | undefined);
}

function resolveRevoked(
  revoked: CapabilitySubject["revoked"],
): readonly PluginPermission[] {
  if (typeof revoked === "function") {
    try {
      const list = revoked();
      return Array.isArray(list) ? list : [];
    } catch {
      // Fail closed: a broken override source must never widen access.
      // Resolving to all recognized capabilities revokes everything for
      // external plugins, leaving an empty effective set at the capability
      // gate until the override source is healthy again.
      return PLUGIN_PERMISSIONS;
    }
  }
  return Array.isArray(revoked) ? revoked : [];
}

/** Legacy sources keep the full AppHandle surface unchanged (ADR-0008 边界). */
export function isLegacySource(source: PluginSource): boolean {
  return source === "builtin" || source === "obsidian";
}

/**
 * Derive the effective capability set for a record.
 *
 * - Legacy tier (`builtin`, `obsidian`): all recognized permissions; the user
 *   revocation layer is not offered for these sources and is ignored here.
 * - External tier: only declared permissions that are recognized, minus the
 *   user-revoked capabilities (#403 runtime downgrade). Revoking can only
 *   narrow this set, never add a capability. The parser already drops unknown
 *   entries, but the intersection is defensive: a raw script that smuggles an
 *   unrecognized string into `permissions` does not gain a capability by it.
 */
export function deriveEffectivePermissions(
  source: PluginSource,
  declared: readonly PluginPermission[] | undefined,
  revoked?: readonly PluginPermission[] | undefined,
): ReadonlySet<PluginPermission> {
  if (isLegacySource(source)) return new Set(PLUGIN_PERMISSIONS);
  const known = new Set<string>(PLUGIN_PERMISSIONS);
  // Defensive: an external script can hand over a non-iterable shape; the
  // manager normalizes through the parser before this point, but the gate must
  // never throw a generic TypeError on a malformed value.
  const declaredList = Array.isArray(declared) ? declared : [];
  const revokedSet = new Set<string>(Array.isArray(revoked) ? revoked : []);
  const allowed = new Set<PluginPermission>();
  for (const permission of declaredList) {
    if (known.has(permission) && !revokedSet.has(permission)) allowed.add(permission);
  }
  return allowed;
}

/** Whether the subject may touch `permission` at the seam. */
export function isCapabilityAllowed(
  source: PluginSource,
  declared: readonly PluginPermission[] | undefined,
  permission: PluginPermission,
  revoked?: readonly PluginPermission[],
): boolean {
  return deriveEffectivePermissions(source, declared, revoked).has(permission);
}

/**
 * Thrown when a plugin crosses the capability seam without an effective
 * permission. Carries the plugin id, source and the refused capability so the
 * manager can record an observable issue rather than silently swallowing it;
 * `reason` distinguishes an undeclared capability from one the user revoked.
 */
export class CapabilityDeniedError extends Error {
  readonly pluginId: string;
  readonly source: PluginSource;
  readonly permission: PluginPermission;
  readonly reason: CapabilityDenialReason;

  constructor(
    pluginId: string,
    source: PluginSource,
    permission: PluginPermission,
    reason: CapabilityDenialReason = "undeclared",
  ) {
    super(`[plugins] plugin "${pluginId}" (${source}) denied capability "${permission}"`);
    this.name = "CapabilityDeniedError";
    this.pluginId = pluginId;
    this.source = source;
    this.permission = permission;
    this.reason = reason;
  }
}

/** A per-plugin gate: the manager creates one per record and hands it to the
 *  wrapped handle. `check` throws `CapabilityDeniedError` unless the capability
 *  is in the effective set; `onDenied` runs before the throw so the manager
 *  can record the denial as an observable issue. */
export interface CapabilityGate {
  /** The effective capability set for the subject (re-derived per read). */
  readonly effective: ReadonlySet<PluginPermission>;
  /** Assert the subject may touch `permission`; throws otherwise. */
  check(permission: PluginPermission): void;
}

/** Build a gate over a subject. The gate is pure apart from the optional
 *  `onDenied` side effect supplied by the manager. Effective permissions are
 *  re-derived on every check so runtime revocations apply immediately. */
export function createCapabilityGate(
  subject: CapabilitySubject,
  onDenied?: (err: CapabilityDeniedError) => void,
): CapabilityGate {
  const derive = (): ReadonlySet<PluginPermission> =>
    deriveEffectivePermissions(subject.source, subject.permissions ?? [], resolveRevoked(subject.revoked));
  return {
    get effective() {
      return derive();
    },
    check(permission) {
      const effective = derive();
      if (effective.has(permission)) return;
      // Only a capability that would be granted from the declaration but was
      // removed by an override counts as a user revocation; anything else was
      // never declared in the first place. On a throwing `revoked()` source,
      // fail-closed resolution returns all PLUGIN_PERMISSIONS, so declared
      // capabilities are consistently reported as `revoked` while undeclared
      // ones stay `undeclared`.
      const declaredOnly = deriveEffectivePermissions(subject.source, subject.permissions ?? []);
      const reason: CapabilityDenialReason =
        declaredOnly.has(permission) && resolveRevoked(subject.revoked).includes(permission)
          ? "revoked"
          : "undeclared";
      const err = new CapabilityDeniedError(subject.id, subject.source, permission, reason);
      onDenied?.(err);
      throw err;
    },
  };
}
