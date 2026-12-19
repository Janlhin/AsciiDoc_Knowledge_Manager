// @vitest-environment jsdom
/**
 * A3: pre-save conflict detection.
 *
 *  - a baseline-matched checked write lands and clears the dirty flag;
 *  - a mismatched baseline returns a structured conflict: the backend writes
 *    NOTHING, the buffer stays dirty, an event is emitted, and no retry/overwrite
 *    happens;
 *  - the three resolution actions behave: keep-mine forces the buffer to disk,
 *    accept-disk replaces the buffer with the on-disk version, save-copy writes
 *    a copy without touching the original.
 *
 * The vault is an in-memory stub behind the real DocumentManager; the checked
 * write outcome is injected per test. No Tauri I/O.
 */
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { Vault } from "@core/vault";
import { DocumentManager } from "@core/documents";
import type { WriteOutcome, BaseVersion } from "@core/vault";

type CheckedFn = (
  path: string,
  content: string,
  expected: BaseVersion,
) => Promise<WriteOutcome>;

function makeVault(seed: Record<string, string>, checked: CheckedFn) {
  const files = new Map(Object.entries(seed));
  const checkedCalls: Array<{ path: string; content: string; expected: BaseVersion }> = [];
  const vault = {
    files,
    fileExists: (p: string) => files.has(p),
    read: async (p: string) => files.get(p) ?? "",
    readFresh: async (p: string) => files.get(p) ?? "",
    modify: async (p: string, c: string) => {
      files.set(p, c);
    },
    create: async (p: string, c: string) => {
      if (files.has(p)) throw new Error(`File already exists: ${p}`);
      files.set(p, c);
    },
    uniquePath: (folder: string, base: string, ext: string) => {
      const prefix = folder ? `${folder}/` : "";
      const suffix = ext ? `.${ext}` : "";
      let candidate = `${prefix}${base}${suffix}`;
      let n = 1;
      while (files.has(candidate)) {
        candidate = `${prefix}${base} ${n}${suffix}`;
        n++;
      }
      return candidate;
    },
    stat: async (p: string) =>
      files.has(p) ? { mtimeMs: 1000, size: files.get(p)!.length } : null,
    writeFileChecked: async (p: string, c: string, expected: BaseVersion) => {
      checkedCalls.push({ path: p, content: c, expected });
      const outcome = await checked(p, c, expected);
      // mirrors the real adapter: an ok outcome persists the bytes, conflict writes nothing
      if (outcome.status === "ok") files.set(p, c);
      return outcome;
    },
  } as unknown as Vault & {
    files: Map<string, string>;
    checkedCalls: typeof checkedCalls;
  };
  (vault as unknown as { checkedCalls: typeof checkedCalls }).checkedCalls = checkedCalls;
  return vault;
}

async function makeManager(seed: Record<string, string>, checked: CheckedFn) {
  const events = new EventBus();
  const vault = makeVault(seed, checked);
  const manager = new DocumentManager(vault, events);
  return { events, vault, manager };
}

describe("A3 checked save / conflict detection", () => {
  it("writes when the baseline matches and clears dirty", async () => {
    const { manager, vault } = await makeManager(
      { "note.md": "v1" },
      async (_p, c) => ({ status: "ok", current: { mtimeMs: 1000, size: c.length } }),
    );
    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "X" }]);

    await manager.flushAll();

    expect(vault.files.get("note.md")).toBe("Xv1");
    expect(handle.isConflicted()).toBe(false);
    expect(handle.getConflict()).toBeNull();
  });

  it("passes the captured baseline (mtime + size) to the checked write", async () => {
    const { manager, vault } = await makeManager(
      { "note.md": "v1" },
      async (_p, c) => ({ status: "ok", current: { mtimeMs: 1000, size: c.length } }),
    );
    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "X" }]);
    await manager.flushAll();

    const calls = (vault as unknown as { checkedCalls: Array<{ expected: BaseVersion }> }).checkedCalls;
    expect(calls).toHaveLength(1);
    expect(calls[0].expected.mtimeMs).toBe(1000);
    expect(calls[0].expected.size).toBe(2);
  });

  it("keeps the buffer dirty and writes nothing on conflict, and emits an event", async () => {
    const onConflict = vi.fn();
    const { events, manager, vault } = await makeManager(
      { "note.md": "disk-v1" },
      async () => ({ status: "conflict", current: { mtimeMs: 2000, size: 9 } }),
    );
    events.on("document:conflict", onConflict);

    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "mine-" }]);
    await manager.flushAll();

    // disk untouched
    expect(vault.files.get("note.md")).toBe("disk-v1");
    // buffer still dirty / conflicted
    expect(handle.isConflicted()).toBe(true);
    expect(handle.getConflict()?.status).toBe("conflict");
    expect(handle.getText()).toBe("mine-disk-v1");
    expect(onConflict).toHaveBeenCalledWith({ path: "note.md" });
  });

  it("keep-mine forces the buffer to disk and clears the conflict", async () => {
    const { manager, vault } = await makeManager(
      { "note.md": "disk-v1" },
      async () => ({ status: "conflict", current: { mtimeMs: 2000, size: 9 } }),
    );
    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "mine-" }]);
    await manager.flushAll();

    await manager.resolveConflict("note.md", "keep-mine");

    expect(vault.files.get("note.md")).toBe("mine-disk-v1");
    expect(handle.isConflicted()).toBe(false);
  });

  it("accept-disk replaces the buffer with the on-disk version", async () => {
    const { manager, vault } = await makeManager(
      { "note.md": "disk-v1" },
      async () => ({ status: "conflict", current: { mtimeMs: 2000, size: 9 } }),
    );
    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "mine-" }]);
    await manager.flushAll();

    await manager.resolveConflict("note.md", "accept-disk");

    expect(handle.getText()).toBe("disk-v1");
    expect(handle.isConflicted()).toBe(false);
    expect(vault.files.get("note.md")).toBe("disk-v1");
  });

  it("save-copy writes a copy and leaves the original disk and conflict alone", async () => {
    const { manager, vault } = await makeManager(
      { "note.md": "disk-v1" },
      async () => ({ status: "conflict", current: { mtimeMs: 2000, size: 9 } }),
    );
    const handle = await manager.acquire("note.md");
    handle.applyExternalEdits([{ from: 0, to: 0, insert: "mine-" }]);
    await manager.flushAll();

    const copy = await manager.resolveConflict("note.md", "save-copy");

    expect(copy).not.toBeNull();
    expect(vault.files.get(copy!)).toBe("mine-disk-v1");
    expect(vault.files.get("note.md")).toBe("disk-v1");
    expect(handle.isConflicted()).toBe(true);
  });
});
