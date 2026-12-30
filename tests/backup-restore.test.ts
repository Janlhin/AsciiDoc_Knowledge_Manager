// @vitest-environment jsdom
/**
 * Archive restore: plain (legacy) and encrypted archives extract to a chosen
 * directory through the injected restore IO.
 *
 * These pin the end-to-end happy path in pure JS: build archive → write →
 * open for names only → probe → confirm → read/write one entry at a time.
 * The native per-file write is covered by the Rust restore_write_file tests.
 */
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import {
  openRestoreArchive,
  restoreEntries,
  runBackup,
  runEncryptedBackup,
  type BackupIO,
  type RestoreArchive,
  type RestoreIO,
} from "@core/backup";
import { generateRecoveryCode } from "@core/backup/backupCrypto";
import type { Vault } from "@core/vault";

const VAULT = "C:\\Vaults\\Notes";
const RESTORE_TOKEN = "restore-token";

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
    writeBinary: vi.fn(async (_token: string, name: string, bytes: Uint8Array) => {
      written.set(name, bytes);
    }),
    listBackups: vi.fn(async () => [...written.keys()]),
    deleteBackup: vi.fn(async () => {}),
  };
  return { io, written };
}

function makeRestoreIO() {
  const files = new Map<string, Uint8Array>();
  const io: RestoreIO = {
    probe: vi.fn(async (_session: string, relPaths: string[]) => ({
      conflicts: [],
      conflictCount: 0,
      newCount: relPaths.length,
    })),
    confirm: vi.fn(async () => true),
    writeRestoredFile: vi.fn(async (_session: string, relPath: string, bytes: Uint8Array) => {
      files.set(relPath, bytes);
      return "written" as const;
    }),
    finish: vi.fn(async () => ({ written: files.size, skipped: 0 })),
  };
  return { io, files };
}

function archiveBytes(written: Map<string, Uint8Array>): Uint8Array {
  const entry = [...written.entries()].find(([p]) => /\.(zip|adkmenc)$/.test(p));
  if (!entry) throw new Error("no archive written");
  return entry[1];
}

async function runRestoreFlow(
  archive: Uint8Array,
  credential: { password?: string; recoveryCode?: string },
  io: RestoreIO,
): Promise<void> {
  const opened = await openRestoreArchive(archive, credential);
  await io.probe(RESTORE_TOKEN, opened.relPaths);
  const approved = await io.confirm(RESTORE_TOKEN, opened.relPaths.length);
  if (!approved) return;
  await restoreEntries(RESTORE_TOKEN, opened, io);
}

describe("restoreEntries", () => {
  it("restores a legacy plain ZIP without a credential", async () => {
    const vault = makeVault();
    const { io, written } = makeBackupIO();
    const result = await runBackup(vault, io, {
      dir: VAULT.replace("Notes", "Backups"),
      dirToken: "bk-token",
      keep: 10,
      now: Date.now(),
    });
    expect(result.ok).toBe(true);

    const restore = makeRestoreIO();
    await runRestoreFlow(archiveBytes(written), {}, restore.io);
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
      {
        dir: VAULT.replace("Notes", "Backups"),
        dirToken: "bk-token",
        keep: 10,
        now: Date.now(),
      },
      { password, recoveryCode: code },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const sidecar = [...written.entries()].find(([p]) => p.endsWith(".manifest.json"));
    expect(sidecar).toBeDefined();
    expect(sidecar![0].split("/").pop()).toBe(`${result.name.replace(/\.adkmenc$/, "")}.manifest.json`);

    const restore = makeRestoreIO();
    await runRestoreFlow(archiveBytes(written), { password }, restore.io);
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
      {
        dir: VAULT.replace("Notes", "Backups"),
        dirToken: "bk-token",
        keep: 10,
        now: Date.now(),
      },
      { password: "another-pw", recoveryCode: code },
    );
    expect(result.ok).toBe(true);

    const restore = makeRestoreIO();
    await runRestoreFlow(archiveBytes(written), { recoveryCode: code }, restore.io);
    expect(restore.files.has("note/a.md")).toBe(true);
  });

  it("keeps a hand-built plain ZIP readable through the restore path", async () => {
    const zip = new JSZip();
    zip.file("fresh/note.md", "hand-built");
    const bytes = await zip.generateAsync({ type: "uint8array" });

    const restore = makeRestoreIO();
    await runRestoreFlow(bytes, {}, restore.io);
    const restored = restore.files;
    expect(restored.size).toBe(1);
    expect(new TextDecoder().decode(restored.get("fresh/note.md")!)).toBe("hand-built");
  });
});

describe("streaming restore archive", () => {
  it("openRestoreArchive lists names only and does not decompress any entry", async () => {
    const zip = new JSZip();
    zip.file("fresh/note.md", "hand-built");
    const bytes = await zip.generateAsync({ type: "uint8array" });

    const opened = await openRestoreArchive(bytes, {});
    expect(opened.relPaths).toEqual(["fresh/note.md"]);
    // The handle carries no pre-extracted payload: only names plus a lazy reader.
    expect(Object.keys(opened).sort()).toEqual(["readEntry", "relPaths"]);
    expect(opened).not.toHaveProperty("bytes");
    const readSpy = vi.spyOn(opened, "readEntry");
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("restoreEntries reads one entry, writes it, then moves to the next", async () => {
    const relPaths = ["note/a.md", "note/b.md"];
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const archive: RestoreArchive = {
      relPaths,
      async readEntry(rel) {
        order.push(`read:${rel}`);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new TextEncoder().encode(rel);
      },
    };
    const io: RestoreIO = {
      probe: vi.fn(async () => ({ conflicts: [], conflictCount: 0, newCount: relPaths.length })),
      confirm: vi.fn(async () => true),
      writeRestoredFile: vi.fn(async (_session, rel) => {
        order.push(`write:${rel}`);
        inFlight -= 1;
        return "written";
      }),
      finish: vi.fn(async () => ({ written: relPaths.length, skipped: 0 })),
    };

    const summary = await restoreEntries(RESTORE_TOKEN, archive, io);

    expect(order).toEqual([
      "read:note/a.md",
      "write:note/a.md",
      "read:note/b.md",
      "write:note/b.md",
    ]);
    // At no point were two unwritten entries held in memory.
    expect(maxInFlight).toBe(1);
    expect(inFlight).toBe(0);
    expect(summary).toEqual({ written: 2, skipped: 0 });
  });

  it("propagates a readEntry failure and stops writing later entries", async () => {
    const archive: RestoreArchive = {
      relPaths: ["good.md", "bad.md", "later.md"],
      async readEntry(rel) {
        if (rel === "bad.md") throw new Error("boom");
        return new TextEncoder().encode(rel);
      },
    };
    const writeCalls: string[] = [];
    const io: RestoreIO = {
      probe: vi.fn(async () => ({ conflicts: [], conflictCount: 0, newCount: 3 })),
      confirm: vi.fn(async () => true),
      writeRestoredFile: vi.fn(async (_session, rel) => {
        writeCalls.push(rel);
        return "written";
      }),
      finish: vi.fn(async () => ({ written: 0, skipped: 0 })),
    };

    await expect(restoreEntries(RESTORE_TOKEN, archive, io)).rejects.toThrow("boom");
    // The entry after the failing one is never touched.
    expect(writeCalls).toEqual(["good.md"]);
    expect(io.finish).not.toHaveBeenCalled();
  });

  it("does not write anything when the native gate rejects", async () => {
    const zip = new JSZip();
    zip.file("fresh/note.md", "hand-built");
    const bytes = await zip.generateAsync({ type: "uint8array" });

    const restore = makeRestoreIO();
    vi.mocked(restore.io.confirm).mockResolvedValueOnce(false);
    await runRestoreFlow(bytes, {}, restore.io);

    expect(restore.io.writeRestoredFile).not.toHaveBeenCalled();
    expect(restore.io.finish).not.toHaveBeenCalled();
  });
});
