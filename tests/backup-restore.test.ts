// @vitest-environment jsdom
/**
 * Archive restore: plain (legacy) and encrypted archives extract to a chosen
 * directory through the injected restore IO.
 *
 * These pin the end-to-end happy path in pure JS: build archive → write →
 * read back → decrypt when needed → extract. The native per-file write is
 * covered by the Rust restore_write_file tests.
 */
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import {
  runBackup,
  runEncryptedBackup,
  restoreArchiveToDir,
  type BackupIO,
  type RestoreWriteIO,
} from "@core/backup";
import { generateRecoveryCode } from "@core/backupCrypto";
import type { Vault } from "@core/vault";

const VAULT = "C:\\Vaults\\Notes";
const OUT_DIR = "C:\\Restore\\Here";

const DOCS: Record<string, string> = {
  "note/a.md": "alpha body",
  "note/b.md": "beta body",
};
const CONFIG: Record<string, string> = { "app.json": "{\"theme\":\"dark\"}" };

function makeVault(): Vault {
  const files = Object.keys(DOCS).map((path) => ({
    kind: "file" as const,
    path,
    name: path.split("/").pop() ?? path,
    basename: (path.split("/").pop() ?? path).replace(/\.[^.]+$/, ""),
    extension: (path.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase(),
  }));
  const vault = {
    getFiles: () => files,
    read: async (p: string) => DOCS[p] ?? "",
    readBinary: async (p: string) => new TextEncoder().encode(DOCS[p] ?? ""),
    getVaultPath: () => VAULT,
    adapter: {
      listConfigDir: async (rel: string) => {
        const prefix = rel === "" ? "" : `${rel}/`;
        return Object.keys(CONFIG)
          .filter((k) => k.startsWith(prefix))
          .map((k) => ({ name: k.slice(prefix.length).split("/")[0]!, isDir: false }));
      },
      readConfig: async (rel: string) => CONFIG[rel] ?? null,
    },
  };
  return vault as unknown as Vault;
}

function makeBackupIO() {
  const written = new Map<string, Uint8Array>();
  const io: BackupIO = {
    writeBinary: vi.fn(async (_path: string, bytes: Uint8Array) => {
      written.set(_path, bytes);
    }),
    listBackups: vi.fn(async () => [...written.keys()].map((p) => p.split("/").pop()!)),
    deleteBackup: vi.fn(async () => {}),
  };
  return { io, written };
}

function makeRestoreIO() {
  const files = new Map<string, Uint8Array>();
  const io: RestoreWriteIO = {
    writeRestoredFile: vi.fn(async (_dir: string, relPath: string, bytes: Uint8Array) => {
      files.set(relPath, bytes);
    }),
  };
  return { io, files };
}

function archiveBytes(written: Map<string, Uint8Array>): Uint8Array {
  const entry = [...written.entries()].find(([p]) => /\.(zip|adkmenc)$/.test(p));
  if (!entry) throw new Error("no archive written");
  return entry[1];
}

describe("restoreArchiveToDir", () => {
  it("restores a legacy plain ZIP without a credential", async () => {
    const vault = makeVault();
    const { io, written } = makeBackupIO();
    const result = await runBackup(vault, io, { dir: VAULT.replace("Notes", "Backups"), keep: 10, now: Date.now() });
    expect(result.ok).toBe(true);

    const restore = makeRestoreIO();
    await restoreArchiveToDir(archiveBytes(written), OUT_DIR, {}, restore.io);
    const restored = restore.files;
    expect(restored.size).toBeGreaterThanOrEqual(3);
    expect(new TextDecoder().decode(restored.get("note/a.md")!)).toBe(DOCS["note/a.md"]);
    expect(new TextDecoder().decode(restored.get("note/b.md")!)).toBe(DOCS["note/b.md"]);
    expect(restored.has(".obsidian/app.json")).toBe(true);
  });

  it("restores an encrypted archive through the password", async () => {
    const vault = makeVault();
    const { io, written } = makeBackupIO();
    const password = "restore-password-42";
    const code = generateRecoveryCode();
    const result = await runEncryptedBackup(
      vault,
      io,
      { dir: VAULT.replace("Notes", "Backups"), keep: 10, now: Date.now() },
      { password, recoveryCode: code },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const sidecar = [...written.entries()].find(([p]) => p.endsWith(".manifest.json"));
    expect(sidecar).toBeDefined();
    expect(sidecar![0].split("/").pop()).toBe(`${result.name.replace(/\.adkmenc$/, "")}.manifest.json`);

    const restore = makeRestoreIO();
    await restoreArchiveToDir(archiveBytes(written), OUT_DIR, { password }, restore.io);
    const restored = restore.files;
    expect(new TextDecoder().decode(restored.get("note/a.md")!)).toBe(DOCS["note/a.md"]);
    expect(new TextDecoder().decode(restored.get("note/b.md")!)).toBe(DOCS["note/b.md"]);
  });

  it("restores an encrypted archive through the recovery code", async () => {
    const vault = makeVault();
    const { io, written } = makeBackupIO();
    const code = generateRecoveryCode();
    const result = await runEncryptedBackup(
      vault,
      io,
      { dir: VAULT.replace("Notes", "Backups"), keep: 10, now: Date.now() },
      { password: "another-pw", recoveryCode: code },
    );
    expect(result.ok).toBe(true);

    const restore = makeRestoreIO();
    await restoreArchiveToDir(archiveBytes(written), OUT_DIR, { recoveryCode: code }, restore.io);
    const restored = restore.files;
    expect(restored.has("note/a.md")).toBe(true);
  });

  it("keeps a hand-built plain ZIP readable through the restore path", async () => {
    const zip = new JSZip();
    zip.file("fresh/note.md", "hand-built");
    const bytes = await zip.generateAsync({ type: "uint8array" });

    const restore = makeRestoreIO();
    await restoreArchiveToDir(bytes, OUT_DIR, {}, restore.io);
    const restored = restore.files;
    expect(restored.size).toBe(1);
    expect(new TextDecoder().decode(restored.get("fresh/note.md")!)).toBe("hand-built");
  });
});
