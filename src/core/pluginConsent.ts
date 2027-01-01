/**
 * Plugin trust / consent records with a versioned store (#403).
 *
 * Legacy store (`geode.plugins.trusted.v1`): `{ [vaultRoot]: string[] }` where
 * each string is a content-pinned identity (`name@hash` for `.geode/plugins`
 * files, `obsidian:<dir>:<id>@<hash>` for community plugins). It stays
 * readable forever so existing installs keep their trust / consent decisions.
 *
 * Current store (`geode.plugins.trusted.v2`):
 *
 * ```json
 * {
 *   "version": 2,
 *   "vaults": {
 *     "<vaultRoot>": [
 *       { "id": "name@hash", "revokedPermissions": ["network"] }
 *     ]
 *   }
 * }
 * ```
 *
 * Each consent record gains an optional permission-override field
 * (`revokedPermissions`): the capabilities the user explicitly revoked for
 * that plugin. The override layer can only narrow what the manifest declares
 * — it never grants a capability. Reads merge v1 (as records without
 * overrides) with v2, where v2 wins for the same id; writes go to v2 only so
 * an older build that only knows v1 never silently keeps running a plugin
 * whose permissions the user revoked. Malformed payloads and unknown versions
 * are ignored instead of throwing.
 */
import {
  normalizeRevokedPermissions,
  type RevocablePluginPermission,
} from "./pluginPermissions";

/** Legacy trust / consent store key (read-only from this version on). */
export const LEGACY_CONSENT_KEY = "geode.plugins.trusted.v1";
/** Versioned consent store key that carries permission overrides. */
export const CONSENT_STORE_KEY = "geode.plugins.trusted.v2";
export const CONSENT_STORE_VERSION = 2;

/** One remembered consent / trust decision for a vault. */
export interface PluginConsentRecord {
  /** Content-pinned identity: `name@hash`, `obsidian:<dir>:<id>@<hash>` or `plugin:<id>`. */
  id: string;
  /** User revocations for this plugin (override layer; omitted = none). */
  revokedPermissions?: RevocablePluginPermission[];
}

interface ConsentStoreV2 {
  version: typeof CONSENT_STORE_VERSION;
  vaults: Record<string, PluginConsentRecord[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — decision stays session-local */
  }
}

/** Legacy v1 store: `{ [root]: string[] }`; malformed roots/ids are dropped. */
function readLegacyStore(): Record<string, string[]> {
  const raw = safeGetItem(LEGACY_CONSENT_KEY);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [root, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const ids = list.filter((item): item is string => typeof item === "string" && item.length > 0);
      if (ids.length > 0) out[root] = ids;
    }
    return out;
  } catch {
    return {};
  }
}

function parseConsentRecord(value: unknown): PluginConsentRecord | null {
  if (!isRecord(value)) return null;
  const id = value["id"];
  if (typeof id !== "string" || id.length === 0) return null;
  const revoked = normalizeRevokedPermissions(value["revokedPermissions"]);
  return revoked.length > 0 ? { id, revokedPermissions: revoked } : { id };
}

/** Current v2 store; an unknown version or malformed shape yields an empty map. */
function readV2Store(): Record<string, PluginConsentRecord[]> {
  const raw = safeGetItem(CONSENT_STORE_KEY);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed["version"] !== CONSENT_STORE_VERSION) return {};
    const vaults = parsed["vaults"];
    if (!isRecord(vaults)) return {};
    const out: Record<string, PluginConsentRecord[]> = {};
    for (const [root, list] of Object.entries(vaults)) {
      if (!Array.isArray(list)) continue;
      const records: PluginConsentRecord[] = [];
      const seen = new Set<string>();
      for (const item of list) {
        const record = parseConsentRecord(item);
        if (!record || seen.has(record.id)) continue;
        seen.add(record.id);
        records.push(record);
      }
      out[root] = records;
    }
    return out;
  } catch {
    return {};
  }
}

function writeV2Store(vaults: Record<string, PluginConsentRecord[]>): void {
  const store: ConsentStoreV2 = {
    version: CONSENT_STORE_VERSION,
    vaults,
  };
  safeSetItem(CONSENT_STORE_KEY, JSON.stringify(store));
}

/** Drop empty vault buckets so the stored object stays compact. */
function pruneVaults(
  vaults: Record<string, PluginConsentRecord[]>,
): Record<string, PluginConsentRecord[]> {
  const out: Record<string, PluginConsentRecord[]> = {};
  for (const [root, list] of Object.entries(vaults)) {
    if (list.length > 0) out[root] = list;
  }
  return out;
}

/** One consent record by vault root + identity, or `undefined` when unknown. */
export function getConsentRecord(root: string, id: string): PluginConsentRecord | undefined {
  if (typeof id !== "string" || id.length === 0) return undefined;
  const fromV2 = (readV2Store()[root] ?? []).find((record) => record.id === id);
  if (fromV2) return fromV2;
  const inLegacy = (readLegacyStore()[root] ?? []).includes(id);
  return inLegacy ? { id } : undefined;
}

/**
 * Remember a consent / trust decision without touching existing permission
 * overrides. Already-known ids (in either store generation) are left as-is.
 */
export function rememberConsentRecord(root: string, id: string): void {
  if (typeof id !== "string" || id.length === 0) return;
  if (getConsentRecord(root, id) !== undefined) return;
  const vaults = readV2Store();
  const list = vaults[root] ?? [];
  writeV2Store(pruneVaults({ ...vaults, [root]: [...list, { id }] }));
}

/**
 * Persist the permission-override field on an EXISTING consent record for `id`.
 * Only revocable, recognized capabilities are kept (canonical order); an empty
 * list clears the override. A missing consent record is a strict no-op:
 * revoking permissions must never create a trust / consent decision (CR-003),
 * otherwise a user trying to narrow an untrusted plugin's capabilities would
 * elevate its trust state instead. Legacy v1 entries are existing consent
 * records, so a v2 override record may be created for them (v2 wins on reads).
 */
export function setConsentRevokedPermissions(
  root: string,
  id: string,
  revoked: readonly RevocablePluginPermission[],
): void {
  if (typeof id !== "string" || id.length === 0) return;
  if (getConsentRecord(root, id) === undefined) return;
  const normalized = normalizeRevokedPermissions(revoked);
  const vaults = readV2Store();
  const list = vaults[root] ?? [];
  const index = list.findIndex((record) => record.id === id);
  if (index === -1) {
    if (normalized.length === 0) return;
    writeV2Store(
      pruneVaults({
        ...vaults,
        [root]: [...list, { id, revokedPermissions: normalized }],
      }),
    );
    return;
  }
  const nextList = [...list];
  nextList[index] = normalized.length > 0 ? { id, revokedPermissions: normalized } : { id };
  writeV2Store(pruneVaults({ ...vaults, [root]: nextList }));
}
