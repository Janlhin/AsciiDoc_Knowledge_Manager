/**
 * issue #415: `offdisk-backup` wipes `GEODE_E2E_BACKUP` with
 * `rmSync(target, { recursive: true, force: true })`. The target must be
 * confined to a throwaway `e2e-backup` path under `os.tmpdir()` before any
 * destructive file operation runs.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBackupTarget } from "./backup-target.mjs";

const TMP_ROOT = path.join(os.tmpdir(), "adkm-e2e-guard-tmp");
const GOOD = path.join(TMP_ROOT, "adkm-e2e-backup");

describe("offdisk-backup target guard (issue #415)", () => {
  it("defaults to an e2e-backup directory inside the temp root", () => {
    expect(resolveBackupTarget(undefined, TMP_ROOT)).toBe(GOOD);
    expect(resolveBackupTarget("", TMP_ROOT)).toBe(GOOD);
  });

  it("accepts normalized temp-root paths containing an e2e-backup segment", () => {
    expect(resolveBackupTarget(path.join(TMP_ROOT, "e2e-backup"), TMP_ROOT))
      .toBe(path.join(TMP_ROOT, "e2e-backup"));
    expect(resolveBackupTarget(path.join(TMP_ROOT, "nested", "my-e2e-backup"), TMP_ROOT))
      .toBe(path.join(TMP_ROOT, "nested", "my-e2e-backup"));
    expect(resolveBackupTarget(GOOD + path.sep, TMP_ROOT)).toBe(GOOD);
    expect(resolveBackupTarget(path.join(TMP_ROOT, "sub", "..", "adkm-e2e-backup"), TMP_ROOT))
      .toBe(GOOD);
  });

  it("rejects a real backup directory or home directory outside the temp root", () => {
    for (const hostile of [
      path.join(os.homedir(), "Documents", "backups", "adkm-e2e-backup"),
      path.join(TMP_ROOT, "..", "outside", "e2e-backup"),
      path.join(TMP_ROOT, "..", "outside"),
      `${TMP_ROOT}-evil/e2e-backup`,
      path.parse(TMP_ROOT).root,
    ]) {
      expect(() => resolveBackupTarget(hostile, TMP_ROOT), hostile)
        .toThrow(/refusing to wipe/);
    }
  });

  it("rejects temp-root paths without an e2e-backup segment, including the temp root itself", () => {
    for (const hostile of [
      TMP_ROOT,
      path.join(TMP_ROOT, "backups"),
      path.join(TMP_ROOT, "adkm-backup"),
      path.join(TMP_ROOT, "e2e-vault"),
    ]) {
      expect(() => resolveBackupTarget(hostile, TMP_ROOT), hostile)
        .toThrow(/refusing to wipe/);
    }
  });

  it("rejects traversal that escapes the temp root before normalization", () => {
    const hostile = path.join(TMP_ROOT, "adkm-e2e-backup", "..", "..", "..", "home", "e2e-backup");
    expect(() => resolveBackupTarget(hostile, TMP_ROOT)).toThrow(/refusing to wipe/);
  });

  it("wires the guard into run.mjs before any recursive rmSync", () => {
    const src = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
    const rm = src.indexOf("rmSync(target, { recursive: true, force: true })");
    const resolve = src.indexOf("resolveBackupTarget(process.env.GEODE_E2E_BACKUP)");
    expect(rm).toBeGreaterThan(-1);
    expect(resolve).toBeGreaterThan(-1);
    expect(resolve).toBeLessThan(rm);
  });
});
