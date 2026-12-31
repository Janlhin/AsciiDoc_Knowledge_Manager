/**
 * Issue #479 — lazy content-hash index for attachment dedupe.
 *
 * Startup never reads attachments: the index only looks at the vault's listed
 * file metadata (`FileNode.size` / `mtime`) and filters candidates into a size
 * bucket matching the incoming bytes' length. Only files in that bucket are
 * read and hashed, and each hash is memoized per vault keyed by path + the
 * listing fingerprint (size + mtime) so repeated imports never re-read an
 * unchanged binary. A file modified between imports (fingerprint changed) is
 * re-hashed on its next bucket probe.
 */
import { sha256HexAsync } from "./hash";
import type { FileNode } from "./types";
import type { Vault } from "./vault";

/** Minimal vault surface the index needs (keeps callers/test doubles easy). */
export type AttachmentHashVault = Pick<Vault, "getFiles" | "readBinary">;

interface CachedHash {
  size: number | undefined;
  mtime: number | undefined;
  hash: string;
}

/** Per-vault memo so hashes never leak between vaults (or tests). */
const vaultCaches = new WeakMap<object, Map<string, CachedHash>>();

function cacheFor(vault: AttachmentHashVault): Map<string, CachedHash> {
  let cache = vaultCaches.get(vault);
  if (!cache) {
    cache = new Map();
    vaultCaches.set(vault, cache);
  }
  return cache;
}

function cachedHash(vault: AttachmentHashVault, file: FileNode): string | null {
  const entry = cacheFor(vault).get(file.path);
  if (!entry) return null;
  if (entry.size !== file.size || entry.mtime !== file.mtime) return null;
  return entry.hash;
}

/**
 * Return the path of an already-present attachment whose content SHA-256
 * equals `data`, or null when none matches.
 *
 * - Size bucketing: a listed file is a candidate only when its size equals
 *   `data.length` (unknown size = must probe, never assumed different).
 * - `accept` narrows candidates further (the caller applies the binary-only
 *   and reuse-scope rules).
 * - Files that vanish or fail to read between list + read are skipped.
 */
export async function findDuplicateAttachment(
  vault: AttachmentHashVault,
  data: Uint8Array,
  accept: (file: FileNode) => boolean,
): Promise<string | null> {
  const candidates = vault
    .getFiles()
    .filter((f) => f.kind === "file" && (f.size === undefined || f.size === data.length) && accept(f));
  if (candidates.length === 0) return null;

  const target = await sha256HexAsync(data);
  for (const file of candidates) {
    let hash = cachedHash(vault, file);
    if (hash === null) {
      let bytes: Uint8Array;
      try {
        bytes = await vault.readBinary(file.path);
      } catch {
        continue;
      }
      hash = await sha256HexAsync(bytes);
      cacheFor(vault).set(file.path, { size: file.size, mtime: file.mtime, hash });
    }
    if (hash === target) return file.path;
  }
  return null;
}
