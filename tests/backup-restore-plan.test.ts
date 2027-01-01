// @vitest-environment jsdom
/**
 * Issue #401 — selective point-in-time restore + conflict diff preview.
 *
 * Pins the planning half of restore: every archive entry is labelled
 * new / conflict / same against the chosen target (conservatively — "same"
 * needs a real byte comparison, because the manifest has no content hash),
 * textual conflicts get a line diff, binaries never do, and only ticked
 * entries are written — a conflict is overwritten only after explicit approval.
 */
import JSZip from "jszip";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESTORE_COMPARE_MAX_BYTES,
  classifyRestoreEntries,
  diffText,
  openRestoreArchive,
  restoreEntries,
  restoreSelectedEntries,
  tauriRestoreIO,
  type RestoreArchive,
  type RestoreExisting,
  type RestoreIO,
  type RestoreInspectIO,
} from "@core/backup";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

async function openZip(files: Record<string, string | Uint8Array>): Promise<RestoreArchive> {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) zip.file(path, content);
  return openRestoreArchive(await zip.generateAsync({ type: "uint8array" }), {});
}

/** Fake target directory: `files` is what already sits at the restore target. */
function fakeTarget(
  files: Record<string, string | Uint8Array>,
  unreadable: string[] = [],
): { inspect: RestoreInspectIO; calls: string[] } {
  const map = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(files)) {
    map.set(path, typeof content === "string" ? enc(content) : content);
  }
  const calls: string[] = [];
  const inspect: RestoreInspectIO = {
    readExisting: vi.fn(async (_session: string, relPath: string, maxBytes: number): Promise<RestoreExisting> => {
      calls.push(relPath);
      const bytes = map.get(relPath);
      if (bytes === undefined) return { exists: false, size: 0, bytes: null };
      if (unreadable.includes(relPath) || bytes.length > maxBytes) {
        return { exists: true, size: bytes.length, bytes: null };
      }
      return { exists: true, size: bytes.length, bytes };
    }),
  };
  return { inspect, calls };
}

interface WriteRecord {
  path: string;
  overwrite: boolean;
  text: string;
}

function fakeRestoreIO(): { io: RestoreIO; writes: WriteRecord[] } {
  const writes: WriteRecord[] = [];
  const io: RestoreIO = {
    probe: vi.fn(async (_session: string, relPaths: string[]) => ({
      conflicts: [],
      conflictCount: 0,
      newCount: relPaths.length,
    })),
    confirm: vi.fn(async () => true),
    writeRestoredFile: vi.fn(async (_session: string, relPath: string, bytes: Uint8Array, overwrite?: boolean) => {
      const flag = overwrite === true;
      writes.push({ path: relPath, overwrite: flag, text: dec(bytes) });
      return flag ? ("overwritten" as const) : ("written" as const);
    }),
    finish: vi.fn(async () => ({
      written: writes.filter((w) => !w.overwrite).length,
      skipped: 0,
      overwritten: writes.filter((w) => w.overwrite).length,
    })),
  };
  return { io, writes };
}

describe("classifyRestoreEntries (#401)", () => {
  it("labels missing targets new, different bytes conflict, identical bytes same", async () => {
    const archive = await openZip({
      "note/a.md": "same body\n",
      "note/b.md": "archive body\n",
      "note/c.md": "brand new\n",
    });
    const { inspect } = fakeTarget({
      "note/a.md": "same body\n",
      "note/b.md": "target body\n",
    });

    const entries = await classifyRestoreEntries(archive, "session-1", inspect);

    expect(entries.map((e) => [e.path, e.status])).toEqual([
      ["note/a.md", "same"],
      ["note/b.md", "conflict"],
      ["note/c.md", "new"],
    ]);
  });

  it("is conservative: an existing file that cannot be compared is a conflict, never same", async () => {
    const archive = await openZip({ "big.md": "some body", "note.md": "body" });
    const { inspect } = fakeTarget({ "big.md": "some body", "note.md": "body" }, ["big.md"]);

    const entries = await classifyRestoreEntries(archive, "s", inspect);

    expect(entries.find((e) => e.path === "big.md")?.status).toBe("conflict");
    expect(entries.find((e) => e.path === "note.md")?.status).toBe("same");
  });

  it("never calls an entry same when its archive bytes cannot be read", async () => {
    const archive: RestoreArchive = {
      relPaths: ["note.md"],
      readEntry: vi.fn(async () => {
        throw new Error("corrupt entry");
      }),
    };
    const inspect: RestoreInspectIO = {
      readExisting: vi.fn(async () => ({ exists: true, size: 4, bytes: enc("body") })),
    };

    const entries = await classifyRestoreEntries(archive, "s", inspect);

    expect(entries).toEqual([{ path: "note.md", status: "conflict", binary: false }]);
  });

  it("does not decompress a new entry just to classify it", async () => {
    const archive = await openZip({ "fresh.md": "hello" });
    const readSpy = vi.spyOn(archive, "readEntry");
    const { inspect } = fakeTarget({});

    const entries = await classifyRestoreEntries(archive, "s", inspect);

    expect(entries).toEqual([{ path: "fresh.md", status: "new", binary: false }]);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("treats a target above the compare cap as a conflict without decompressing the entry", async () => {
    const archive = await openZip({ "big.md": "0123456789abcdef" });
    const readSpy = vi.spyOn(archive, "readEntry");
    const { inspect } = fakeTarget({ "big.md": "fedcba9876543210" });

    const entries = await classifyRestoreEntries(archive, "s", inspect, { maxCompareBytes: 8 });

    expect(entries[0]?.status).toBe("conflict");
    expect(readSpy).not.toHaveBeenCalled();
    expect(RESTORE_COMPARE_MAX_BYTES).toBeGreaterThanOrEqual(1024 * 1024);
  });

  it("marks binary attachments so the UI skips the text diff", async () => {
    const archive = await openZip({
      "note.md": "text",
      "img/photo.png": new Uint8Array([1, 2, 3]),
      ".obsidian/app.json": "{}",
      "archive.tar.gz": new Uint8Array([0]),
    });

    const entries = await classifyRestoreEntries(archive, "s", fakeTarget({}).inspect);
    const byPath = Object.fromEntries(entries.map((e) => [e.path, e.binary]));

    expect(byPath["note.md"]).toBe(false);
    expect(byPath[".obsidian/app.json"]).toBe(false);
    expect(byPath["img/photo.png"]).toBe(true);
    expect(byPath["archive.tar.gz"]).toBe(true);
  });

  it("probes the target one entry at a time and reports progress", async () => {
    const archive = await openZip({ "a.md": "a", "b.md": "b" });
    const { inspect, calls } = fakeTarget({});
    const progress: number[] = [];

    await classifyRestoreEntries(archive, "s", inspect, { onProgress: (done) => progress.push(done) });

    expect(calls).toEqual(["a.md", "b.md"]);
    expect(progress).toEqual([1, 2]);
  });
});

describe("diffText (#401)", () => {
  it("returns only context lines for identical text", () => {
    expect(diffText("a\nb\n", "a\nb\n")).toEqual([
      { kind: "context", text: "a" },
      { kind: "context", text: "b" },
    ]);
  });

  it("shows a changed line as removed then added", () => {
    expect(diffText("a\nb\nc\n", "a\nB\nc\n")).toEqual([
      { kind: "context", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
      { kind: "context", text: "c" },
    ]);
  });

  it("handles added and removed tails and ignores CRLF vs LF line endings", () => {
    expect(diffText("a\r\nb", "a\nb\nc")).toEqual([
      { kind: "context", text: "a" },
      { kind: "context", text: "b" },
      { kind: "added", text: "c" },
    ]);
    expect(diffText("a\nb\n", "a\n")).toEqual([
      { kind: "context", text: "a" },
      { kind: "removed", text: "b" },
    ]);
  });

  it("keeps every line of a very large rewrite (cost fallback stays lossless)", () => {
    const before = Array.from({ length: 1200 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 1200 }, (_, i) => `new ${i}`).join("\n");

    const diff = diffText(before, after);

    expect(diff.filter((l) => l.kind === "removed")).toHaveLength(1200);
    expect(diff.filter((l) => l.kind === "added")).toHaveLength(1200);
    expect(diff.filter((l) => l.kind === "context")).toHaveLength(0);
  });
});

describe("restoreSelectedEntries (#401)", () => {
  it("writes only ticked entries and overwrites only approved conflicts", async () => {
    const archive = await openZip({
      "new.md": "fresh",
      "keep.md": "archive copy",
      "same.md": "identical",
      "untouched.md": "never selected",
    });
    const readSpy = vi.spyOn(archive, "readEntry");
    const { io, writes } = fakeRestoreIO();

    const summary = await restoreSelectedEntries("s", archive, io, {
      paths: ["new.md", "same.md"],
      overwrite: ["keep.md"],
    });

    expect(writes).toEqual([
      { path: "new.md", overwrite: false, text: "fresh" },
      { path: "keep.md", overwrite: true, text: "archive copy" },
      { path: "same.md", overwrite: false, text: "identical" },
    ]);
    expect(readSpy).not.toHaveBeenCalledWith("untouched.md");
    expect(summary).toEqual({ written: 2, skipped: 0, overwritten: 1 });
  });

  it("an entry both ticked and approved is written as an overwrite, once", async () => {
    const archive = await openZip({ "note.md": "body" });
    const { io, writes } = fakeRestoreIO();

    await restoreSelectedEntries("s", archive, io, { paths: ["note.md"], overwrite: ["note.md"] });

    expect(writes).toEqual([{ path: "note.md", overwrite: true, text: "body" }]);
  });

  it("ignores selected paths that are not in the archive", async () => {
    const archive = await openZip({ "a.md": "a" });
    const { io, writes } = fakeRestoreIO();

    await restoreSelectedEntries("s", archive, io, { paths: ["ghost.md"], overwrite: ["phantom.md"] });

    expect(writes).toEqual([]);
    expect(io.finish).toHaveBeenCalledTimes(1);
  });

  it("propagates a read failure and stops writing later entries", async () => {
    const archive: RestoreArchive = {
      relPaths: ["good.md", "bad.md", "later.md"],
      async readEntry(rel) {
        if (rel === "bad.md") throw new Error("boom");
        return enc(rel);
      },
    };
    const writeCalls: string[] = [];
    const io: RestoreIO = {
      probe: vi.fn(async () => ({ conflicts: [], conflictCount: 0, newCount: 3 })),
      confirm: vi.fn(async () => true),
      writeRestoredFile: vi.fn(async (_s, rel) => {
        writeCalls.push(rel);
        return "written";
      }),
      finish: vi.fn(async () => ({ written: 0, skipped: 0 })),
    };

    await expect(
      restoreSelectedEntries("s", archive, io, { paths: ["good.md", "bad.md", "later.md"], overwrite: [] }),
    ).rejects.toThrow("boom");
    expect(writeCalls).toEqual(["good.md"]);
    expect(io.finish).not.toHaveBeenCalled();
  });

  it("keeps restoreEntries as the all-files, create-only default", async () => {
    const archive = await openZip({ "a.md": "a", "b.md": "b" });
    const { io, writes } = fakeRestoreIO();

    await restoreEntries("s", archive, io);

    expect(writes.map((w) => w.path)).toEqual(["a.md", "b.md"]);
    expect(writes.every((w) => !w.overwrite)).toBe(true);
  });
});

describe("tauriRestoreIO (#401 IPC mapping)", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("sends the overwrite flag and overwrite count through the IPC commands", async () => {
    const io = tauriRestoreIO();
    invoke.mockResolvedValueOnce({ status: "overwritten" });
    await expect(io.writeRestoredFile("s", "a.md", new Uint8Array([1]), true)).resolves.toBe("overwritten");
    expect(invoke).toHaveBeenLastCalledWith("restore_write_file", {
      session: "s",
      relPath: "a.md",
      data: "AQ==",
      overwrite: true,
    });

    invoke.mockResolvedValueOnce({ status: "written" });
    await expect(io.writeRestoredFile("s", "b.md", new Uint8Array([2]))).resolves.toBe("written");
    expect(invoke).toHaveBeenLastCalledWith("restore_write_file", {
      session: "s",
      relPath: "b.md",
      data: "Ag==",
      overwrite: false,
    });

    invoke.mockResolvedValueOnce(true);
    await expect(io.confirm("s", 3, 1)).resolves.toBe(true);
    expect(invoke).toHaveBeenLastCalledWith("restore_confirm", { session: "s", total: 3, overwriteCount: 1 });
  });

  it("decodes the existing target bytes and keeps absent or oversized targets as null bytes", async () => {
    const io = tauriRestoreIO();
    invoke.mockResolvedValueOnce({ exists: true, size: 2, data: "aGk=" });
    const existing = await io.readExisting("s", "a.md", 100);
    expect(existing.exists).toBe(true);
    expect(existing.size).toBe(2);
    expect(dec(existing.bytes ?? new Uint8Array())).toBe("hi");
    expect(invoke).toHaveBeenLastCalledWith("restore_read_existing", {
      session: "s",
      relPath: "a.md",
      maxBytes: 100,
    });

    invoke.mockResolvedValueOnce({ exists: true, size: 9999, data: null });
    await expect(io.readExisting("s", "big.bin", 100)).resolves.toEqual({
      exists: true,
      size: 9999,
      bytes: null,
    });

    invoke.mockResolvedValueOnce({ exists: false, size: 0, data: null });
    await expect(io.readExisting("s", "new.md", 100)).resolves.toEqual({
      exists: false,
      size: 0,
      bytes: null,
    });
  });
});
