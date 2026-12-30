// @vitest-environment jsdom
/**
 * Backup target containment.
 *
 * The rule is "never write the archive into the vault it is backing up", and it
 * used to be a plain string prefix comparison. A dot-segment (`C:/vault/../vault/sub`)
 * or a mixed separator (`C:\vault\sub`) slipped past it, so the backup would
 * recurse into itself. These tests pin the segment-normalised comparison.
 */
import { describe, expect, it } from "vitest";
import { checkBackupDir } from "@core/backup";

const VAULT = "C:/Vaults/Blueprint";

describe("checkBackupDir containment", () => {
  it("rejects the vault itself and anything under it", () => {
    for (const dir of [
      VAULT,
      "C:/Vaults/Blueprint/backups",
      "C:\\Vaults\\Blueprint\\backups",
      "c:/vaults/blueprint/Backups",
    ]) {
      expect(checkBackupDir(dir, VAULT), dir).toEqual({ ok: false, reason: "inside-vault" });
    }
  });

  it("rejects dot-segment disguises of an inside path", () => {
    for (const dir of [
      "C:/Vaults/Blueprint/../Blueprint/sub",
      "C:/Vaults/Blueprint/./sub",
      "C:/Vaults/Other/../Blueprint/sub",
      "C:\\Vaults\\Blueprint\\..\\Blueprint\\sub",
    ]) {
      expect(checkBackupDir(dir, VAULT), dir).toEqual({ ok: false, reason: "inside-vault" });
    }
  });

  it("accepts a sibling folder or another volume", () => {
    for (const dir of ["C:/Vaults/Backups", "D:/Backups", "//nas/share/backups", "/home/user/backups"]) {
      expect(checkBackupDir(dir, VAULT).ok, dir).toBe(true);
    }
  });

  it("still rejects relative and empty targets", () => {
    expect(checkBackupDir("backups", VAULT)).toEqual({ ok: false, reason: "relative" });
    expect(checkBackupDir("   ", VAULT)).toEqual({ ok: false, reason: "empty" });
  });

  it("normalises Windows drive .. and POSIX root / with segment containment", () => {
    expect(checkBackupDir("C:/..", "C:/")).toEqual({ ok: false, reason: "inside-vault" });
    expect(checkBackupDir("C:/vault/../..", "C:/")).toEqual({ ok: false, reason: "inside-vault" });
    expect(checkBackupDir("/home/user/backups", "/")).toEqual({ ok: false, reason: "inside-vault" });
    expect(checkBackupDir("/", "/")).toEqual({ ok: false, reason: "inside-vault" });
    expect(checkBackupDir("C:/..", VAULT).ok).toBe(true);
    expect(checkBackupDir("D:/backups", "C:/").ok).toBe(true);
    expect(checkBackupDir("//nas/share/backups", "/").ok).toBe(true);
    expect(checkBackupDir("/home2/backups", "/home").ok).toBe(true);
  });
});
