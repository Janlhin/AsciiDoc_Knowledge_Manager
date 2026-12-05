// @vitest-environment jsdom
/**
 * Vault path guard coverage.
 *
 * `assertSafeRelPath` used to be applied only to the "create/write" half of the
 * API, so a plugin-supplied path could still rename, delete or trash outside the
 * vault (and the guard split on "/" only, letting `..\` through on Windows).
 * These tests pin that every mutating entry point rejects the same hostile forms
 * before touching the adapter.
 */
import { describe, expect, it } from "vitest";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { EventBus } from "@core/events";

const hostile = ["../outside.md", "..\\outside.md", "a/../../b.md", "a\\..\\..\\b.md"];

function freshVault(): Vault {
  return new Vault(new MemoryVaultAdapter({ "ok.md": "hello" }), new EventBus());
}

describe("vault path guard", () => {
  it("rejects traversal in modify()", async () => {
    const vault = freshVault();
    for (const path of hostile) {
      await expect(vault.modify(path, "x"), path).rejects.toThrow(/unsafe vault path/);
    }
  });

  it("rejects traversal on both sides of rename()", async () => {
    const vault = freshVault();
    await expect(vault.rename("../a.md", "b.md")).rejects.toThrow(/unsafe vault path/);
    await expect(vault.rename("ok.md", "..\\b.md")).rejects.toThrow(/unsafe vault path/);
  });

  it("rejects traversal and absolute paths in remove() and trash()", async () => {
    const vault = freshVault();
    for (const path of [...hostile, "/etc/passwd", "C:/Windows/win.ini"]) {
      await expect(vault.remove(path), path).rejects.toThrow(/unsafe vault path/);
      await expect(vault.trash(path), path).rejects.toThrow(/unsafe vault path/);
    }
  });

  it("rejects a traversal or absolute restore target", async () => {
    const vault = freshVault();
    await expect(vault.restoreFromTrash(".trash/x.md", "../x.md")).rejects.toThrow(
      /unsafe vault path/,
    );
    await expect(vault.restoreFromTrash(".trash/x.md", "D:/x.md")).rejects.toThrow(
      /unsafe vault path/,
    );
  });

  it("still accepts ordinary vault-relative paths", async () => {
    const vault = freshVault();
    await expect(vault.modify("ok.md", "changed")).resolves.toBeUndefined();
    await expect(vault.create("folder/new.md", "body")).resolves.toBeUndefined();
  });
});
