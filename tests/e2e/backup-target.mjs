import os from "node:os";
import path from "node:path";

/**
 * Resolve the off-disk backup target for the `offdisk-backup` E2E case.
 * The returned path is passed to `rmSync(target, { recursive: true, force: true })`,
 * so `GEODE_E2E_BACKUP` may only point at a throwaway e2e-backup path under
 * `os.tmpdir()` (mirrors `prepareVault`'s `/e2e-vault/` guard).
 */
export function resolveBackupTarget(envValue, tmpRoot = os.tmpdir()) {
  const tempRoot = path.resolve(tmpRoot);
  const target = path.resolve(envValue || path.join(tempRoot, "adkm-e2e-backup"));
  const rel = path.relative(tempRoot, target);
  const insideTemp = rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  const hasMarker = target.split(/[\\/]/).some((seg) => seg.includes("e2e-backup"));
  if (!insideTemp || !hasMarker) {
    throw new Error(
      `refusing to wipe a non-E2E backup directory (GEODE_E2E_BACKUP must be under ${tempRoot} and contain an e2e-backup segment): ${target}`,
    );
  }
  return target;
}
