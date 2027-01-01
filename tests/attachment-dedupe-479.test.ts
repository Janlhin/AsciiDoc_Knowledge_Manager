// @vitest-environment jsdom
/**
 * Issue #479 — attachment content SHA-256 dedupe.
 *
 * Covers: reuse of an existing identical binary (no new file written, existing
 * path/linktext returned), default-on `adkm.attachments.dedupeByHash` toggle,
 * reuse scope (same folder / attachment folder subtree only), binary-only
 * hashing, lazy size-bucketed hash index with per-vault memoization, and the
 * editor panel notice "Reused assets/xxx.png".
 */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  importAttachment,
  setAttachmentDedupeByHash,
  setAttachmentFolder,
  type ImportAttachmentDeps,
} from "@core/attachments";
import { EventBus } from "@core/events";
import { sha256Hex } from "@core/hash";
import { setLocale, t } from "@core/i18n";
import { MetadataIndex } from "@core/metadata";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { ingestFiles } from "@features/editor/attachments";

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function repeated(length: number, fill: string): Uint8Array {
  return bytesOf(fill.repeat(length));
}

function attachmentsIn(vault: Vault): string[] {
  return vault
    .getFiles()
    .map((f) => f.path)
    .filter((p) => p.startsWith("assets/"))
    .sort();
}

async function setup(seed: Record<string, string> = {}): Promise<{ deps: ImportAttachmentDeps; vault: Vault }> {
  const events = new EventBus();
  const vault = new Vault(new MemoryVaultAdapter(seed), events);
  const metadata = new MetadataIndex(vault, events);
  await vault.load();
  return { deps: { vault, metadata }, vault };
}

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
  setAttachmentFolder("assets");
  setAttachmentDedupeByHash(true);
});

afterEach(() => {
  document.querySelectorAll(".attachment-reuse-notice").forEach((el) => el.remove());
});

describe("#479 attachment content-hash dedupe", () => {
  it("reuses an existing identical attachment without writing a new file", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const data = bytesOf("identical-png-bytes");

    const first = await importAttachment(deps, "notes/a.md", "diagram.png", data);
    expect(first).toEqual({ path: "assets/diagram.png", linktext: "diagram.png", reused: false });

    const second = await importAttachment(deps, "notes/b.md", "diagram.png", new Uint8Array(data));
    expect(second).toEqual({ path: "assets/diagram.png", linktext: "diagram.png", reused: true });

    // A different base name with the same bytes also maps onto the existing file.
    const third = await importAttachment(deps, "notes/b.md", "another-name.png", new Uint8Array(data));
    expect(third.path).toBe("assets/diagram.png");
    expect(third.reused).toBe(true);

    expect(attachmentsIn(vault)).toEqual(["assets/diagram.png"]);
    const written = await vault.readBinary("assets/diagram.png");
    expect(sha256Hex(written)).toBe(sha256Hex(data));
  });

  it("still dedupes same-size different-content attachments by SHA-256, not by size", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const a = bytesOf("AAAAAAAA");
    const b = bytesOf("BBBBBBBB");

    const first = await importAttachment(deps, "notes/a.md", "pic.png", a);
    const second = await importAttachment(deps, "notes/a.md", "pic.png", b);
    expect(first.path).toBe("assets/pic.png");
    expect(second.path).toBe("assets/pic 1.png");
    expect(second.reused).toBe(false);
    expect(attachmentsIn(vault)).toEqual(["assets/pic 1.png", "assets/pic.png"]);
  });

  it("writes a new file when adkm.attachments.dedupeByHash is disabled", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const data = bytesOf("same-bytes");

    await importAttachment(deps, "notes/a.md", "pic.png", data);
    setAttachmentDedupeByHash(false);
    const second = await importAttachment(deps, "notes/a.md", "pic.png", new Uint8Array(data));
    expect(second.path).toBe("assets/pic 1.png");
    expect(second.reused).toBe(false);
    expect(attachmentsIn(vault)).toEqual(["assets/pic 1.png", "assets/pic.png"]);
  });

  it("does not reuse attachments outside the note folder / attachment folder scope", async () => {
    const { deps, vault } = await setup({ "projA/a.md": "# A", "projB/b.md": "# B" });
    const data = bytesOf("cross-project-bytes");
    await vault.createBinary("projB/logo.png", data);

    const imported = await importAttachment(deps, "projA/a.md", "logo.png", new Uint8Array(data));
    expect(imported.reused).toBe(false);
    expect(imported.path).toBe("assets/logo.png");
    // The other project's copy is untouched and a fresh file landed in assets/.
    expect(vault.fileExists("projB/logo.png")).toBe(true);
    expect(attachmentsIn(vault)).toEqual(["assets/logo.png"]);
  });

  it("reuses an attachment in the note's own folder when attachmentFolder is './'", async () => {
    setAttachmentFolder("./");
    const { deps, vault } = await setup({ "projA/a.md": "# A", "projB/b.md": "# B" });
    const data = bytesOf("same-folder-bytes");
    await vault.createBinary("projA/existing.png", data);

    const reused = await importAttachment(deps, "projA/a.md", "fresh-name.png", new Uint8Array(data));
    expect(reused).toEqual({
      path: "projA/existing.png",
      linktext: "existing.png",
      reused: true,
    });

    // Same bytes from a note in another folder must NOT reuse projA's file.
    const other = await importAttachment(deps, "projB/b.md", "fresh-name.png", new Uint8Array(data));
    expect(other.reused).toBe(false);
    expect(other.path).toBe("projB/fresh-name.png");
    expect(attachmentsIn(vault)).toEqual([]);
  });

  it("reuses attachments nested under the configured attachmentFolder", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const data = bytesOf("nested-bytes");
    await vault.createBinary("assets/sub/nested.png", data);

    const reused = await importAttachment(deps, "notes/a.md", "copy.png", new Uint8Array(data));
    expect(reused.path).toBe("assets/sub/nested.png");
    expect(reused.reused).toBe(true);
  });

  it("hashes only binary attachments — editable text files are never reused", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A", "assets/readme.json": '{"a":1}' });
    const readSpy = vi.spyOn(vault, "readBinary");

    // Incoming binary bytes equal to an existing editable text file: no reuse.
    const binary = await importAttachment(deps, "notes/a.md", "pic.bin", bytesOf('{"a":1}'));
    expect(binary.reused).toBe(false);
    expect(binary.path).toBe("assets/pic.bin");
    expect(readSpy.mock.calls.map((c) => c[0])).not.toContain("assets/readme.json");

    // Incoming editable text is not hashed/deduped either.
    const first = await importAttachment(deps, "notes/a.md", "notes.txt", bytesOf("hello text"));
    const second = await importAttachment(deps, "notes/a.md", "notes.txt", bytesOf("hello text"));
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(false);
    expect(second.path).toBe("assets/notes 1.txt");
  });

  it("looks up hashes lazily by size bucket and memoizes per vault", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    await vault.createBinary("assets/wrong-size.png", repeated(24, "x"));
    await vault.createBinary("assets/same-size.png", repeated(12, "y"));
    const readSpy = vi.spyOn(vault, "readBinary");

    const incoming = repeated(12, "z");
    const first = await importAttachment(deps, "notes/a.md", "incoming.png", incoming);
    expect(first.reused).toBe(false);
    expect(first.path).toBe("assets/incoming.png");

    const firstReads = readSpy.mock.calls.map((c) => c[0]);
    expect(firstReads).toContain("assets/same-size.png");
    expect(firstReads).not.toContain("assets/wrong-size.png");

    // Second import: the cached bucket entry matches without re-reading anything.
    // (assets/incoming.png sorts before assets/same-size.png, so the lazy index
    // hashes the still-uncached new file once and never re-reads same-size.png.)
    readSpy.mockClear();
    const second = await importAttachment(deps, "notes/a.md", "incoming.png", new Uint8Array(incoming));
    expect(second.reused).toBe(true);
    expect(second.path).toBe("assets/incoming.png");
    expect(second.linktext).toBe("incoming.png");
    const secondReads = readSpy.mock.calls.map((c) => c[0]);
    expect(secondReads).not.toContain("assets/same-size.png");
    expect(secondReads).not.toContain("assets/wrong-size.png");
  });

  it("serializes concurrent imports so identical pastes reuse one file", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const data = bytesOf("concurrent-paste");
    const [a, b] = await Promise.all([
      importAttachment(deps, "notes/a.md", "Pasted image 1.png", new Uint8Array(data)),
      importAttachment(deps, "notes/a.md", "Pasted image 1.png", new Uint8Array(data)),
    ]);
    expect(a.reused).toBe(false);
    expect(b.reused).toBe(true);
    expect(b.path).toBe(a.path);
    expect(attachmentsIn(vault)).toEqual([a.path]);
  });

  it("defaults to enabled and persists the toggle under adkm.attachments.dedupeByHash", async () => {
    localStorage.removeItem("adkm.attachments.dedupeByHash");
    vi.resetModules();
    const fresh = await import("@core/attachments");
    expect(fresh.attachmentDedupeByHash.get()).toBe(true);
    fresh.setAttachmentDedupeByHash(false);
    expect(localStorage.getItem("adkm.attachments.dedupeByHash")).toBe("false");
    expect(fresh.attachmentDedupeByHash.get()).toBe(false);
    fresh.setAttachmentDedupeByHash(true);
    expect(localStorage.getItem("adkm.attachments.dedupeByHash")).toBe("true");
  });
});

describe("#479 editor panel reuse notice", () => {
  function stubFile(data: Uint8Array, name: string): File {
    return {
      name,
      type: "image/png",
      arrayBuffer: async () => data.slice().buffer,
    } as unknown as File;
  }

  it("shows '已复用 assets/xxx.png' when a pasted attachment is reused", async () => {
    const { deps, vault } = await setup({ "notes/a.md": "# A" });
    const data = bytesOf("notice-bytes");
    const view = new EditorView({ state: EditorState.create({ doc: "" }) });
    document.body.appendChild(view.dom);
    try {
      await ingestFiles(deps, () => "notes/a.md", view, [{ file: stubFile(data, "diagram.png"), name: "diagram.png" }], 0, 0);
      expect(document.querySelector('[data-testid="attachment-reuse-notice"]')).toBeNull();

      setLocale("zh");
      await ingestFiles(
        deps,
        () => "notes/a.md",
        view,
        [{ file: stubFile(new Uint8Array(data), "diagram.png"), name: "diagram.png" }],
        0,
        0,
      );
      const notice = document.querySelector('[data-testid="attachment-reuse-notice"]');
      expect(notice?.textContent).toBe("已复用 assets/diagram.png");
      expect(t("editor.attachmentReused", { path: "assets/diagram.png" })).toBe("已复用 assets/diagram.png");
      expect(attachmentsIn(vault)).toEqual(["assets/diagram.png"]);
    } finally {
      view.destroy();
      view.dom.remove();
    }
  });
});
