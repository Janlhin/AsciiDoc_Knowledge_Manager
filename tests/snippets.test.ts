// @vitest-environment jsdom
/**
 * Issue #471 — inline snippet library + `;` abbreviation expansion.
 *
 * Covers:
 *  1. `adkm.snippets.folder` setting (default "snippets"), persisted RAW;
 *  2. snippet file parsing: `.txt` / `.adoc` only, optional first-line `;trigger description`,
 *     filename fallback, CRLF / BOM tolerance;
 *  3. `$0` cursor placement + `$SELECTION` selected-text wrapping (single-pass);
 *  4. the snippet folder is excluded from `Vault.getIndexableFiles()`, while template
 *     selection (`listTemplates`) keeps returning only real templates;
 *  5. `;trigger` CM6 completion source: trigger gate, candidate ranking, apply semantics.
 */
import { CompletionContext, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GeodeApp } from "@app/AppContext";
import { EventBus } from "@core/events";
import { listTemplates, setTemplateFolder, templateFolder } from "@core/templates";
import {
  expandSnippet,
  isSnippetPath,
  loadSnippets,
  parseSnippetFile,
  setSnippetFolder,
  snippetCandidates,
  snippetFolder,
  snippetTrigger,
  type Snippet,
} from "@core/snippets";
import type { FileNode } from "@core/types";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { snippetCompletionSource } from "../src/features/editor/snippetCompletion";

function fileNode(path: string): FileNode {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    kind: "file",
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
  };
}

async function memoryVault(seed: Record<string, string>): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter(seed), new EventBus());
  await vault.load();
  return vault;
}

function withView(doc: string, anchor: number, head = anchor): EditorView {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return new EditorView({
    state: EditorState.create({ doc, selection: { anchor, head } }),
    parent: host,
  });
}

function runApply(view: EditorView, result: CompletionResult, label: string, to: number): void {
  const option = result.options.find((o) => o.label === label) as Completion | undefined;
  expect(option, `option ${label}`).toBeDefined();
  expect(option?.apply).toBeTypeOf("function");
  (option!.apply as (v: EditorView, c: Completion, from: number, to: number) => void)(
    view,
    option!,
    result.from,
    to,
  );
}

beforeEach(() => {
  localStorage.clear();
  snippetFolder.set("snippets");
  setTemplateFolder("templates");
  document.body.innerHTML = "";
});

afterEach(() => {
  snippetFolder.set("snippets");
  setTemplateFolder("templates");
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("#471 snippet folder setting", () => {
  it("defaults to 'snippets' and persists under adkm.snippets.folder", () => {
    expect(snippetFolder.get()).toBe("snippets");
    setSnippetFolder("library/snips");
    expect(snippetFolder.get()).toBe("library/snips");
    expect(localStorage.getItem("adkm.snippets.folder")).toBe("library/snips");
  });

  it("isSnippetPath follows the configured folder and rejects invalid folders", () => {
    expect(isSnippetPath("snippets/note.adoc")).toBe(true);
    expect(isSnippetPath("snippets/sub/deep.txt")).toBe(true);
    expect(isSnippetPath("snippetsx/note.adoc")).toBe(false);
    expect(isSnippetPath("notes/snippets/note.adoc")).toBe(false);

    setSnippetFolder("library/snips");
    expect(isSnippetPath("library/snips/x.adoc")).toBe(true);
    expect(isSnippetPath("snippets/x.adoc")).toBe(false);

    for (const invalid of ["", "   ", "/", "..", "../snips", "a/../b", ".hidden", "a//b"]) {
      setSnippetFolder(invalid);
      expect(isSnippetPath("snippets/x.adoc"), JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe("#471 parseSnippetFile", () => {
  it("parses first-line ';trigger description' and keeps the body verbatim", () => {
    const parsed = parseSnippetFile(
      "snippets/note.adoc",
      ";note 提示块\n[NOTE]\n====\n$0\n====",
    );
    expect(parsed).toEqual({
      path: "snippets/note.adoc",
      trigger: "note",
      description: "提示块",
      body: "[NOTE]\n====\n$0\n====",
    });
  });

  it("accepts a header without a description", () => {
    const parsed = parseSnippetFile("snippets/src.txt", ";src\n[source,bash]\n----\n$0\n----");
    expect(parsed).toMatchObject({ trigger: "src", description: "", body: "[source,bash]\n----\n$0\n----" });
  });

  it("falls back to the filename stem when the header is omitted", () => {
    const parsed = parseSnippetFile("snippets/xref.adoc", "xref:$0[]");
    expect(parsed).toEqual({
      path: "snippets/xref.adoc",
      trigger: "xref",
      description: "",
      body: "xref:$0[]",
    });
  });

  it("only accepts .txt and .adoc files", () => {
    expect(parseSnippetFile("snippets/note.md", ";note\nbody")).toBeNull();
    expect(parseSnippetFile("snippets/note.png", ";note\nbody")).toBeNull();
    expect(parseSnippetFile("snippets/README", ";note\nbody")).toBeNull();
    expect(parseSnippetFile("snippets/UPPER.ADOC", "body")).not.toBeNull();
  });

  it("tolerates CRLF header lines and a UTF-8 BOM", () => {
    const crlf = parseSnippetFile("snippets/note.adoc", ";note 提示\r\nbody\r\n");
    expect(crlf).toMatchObject({ trigger: "note", description: "提示", body: "body\r\n" });
    const bom = parseSnippetFile("snippets/note.adoc", "\uFEFF;note 提示\nbody");
    expect(bom).toMatchObject({ trigger: "note", description: "提示", body: "body" });
  });

  it("treats a non-header first line as body", () => {
    const parsed = parseSnippetFile("snippets/note.adoc", "; 不是头\nbody");
    expect(parsed).toMatchObject({ trigger: "note", description: "", body: "; 不是头\nbody" });
  });

  it("skips files whose filename cannot form a trigger", () => {
    expect(parseSnippetFile("snippets/my note.adoc", "body")).toBeNull();
    expect(parseSnippetFile("snippets/标准免责声明.adoc", "body")?.trigger).toBe("标准免责声明");
  });
});

describe("#471 expandSnippet", () => {
  it("places the cursor at $0 and drops the marker", () => {
    const expanded = expandSnippet("[NOTE]\n====\n$0\n====");
    expect(expanded.text).toBe("[NOTE]\n====\n\n====");
    expect(expanded.cursor).toBe("[NOTE]\n====\n".length);
  });

  it("defaults the cursor to the end when $0 is absent", () => {
    const expanded = expandSnippet("xref:$0");
    expect(expanded).toEqual({ text: "xref:", cursor: 5 });
    expect(expandSnippet("plain")).toEqual({ text: "plain", cursor: 5 });
  });

  it("wraps the selected text at $SELECTION and honours $0 afterwards", () => {
    const expanded = expandSnippet("[NOTE]\n====\n$SELECTION\n====\n$0", "重要内容");
    expect(expanded.text).toBe("[NOTE]\n====\n重要内容\n====\n");
    expect(expanded.cursor).toBe(expanded.text.length);
    const inline = expandSnippet("**$SELECTION**$0", "bold");
    expect(inline).toEqual({ text: "**bold**", cursor: 8 });
  });

  it("removes $SELECTION when nothing is selected", () => {
    expect(expandSnippet("a$SELECTIONb", "")).toEqual({ text: "ab", cursor: 2 });
  });

  it("is single-pass: markers inside the selection are not re-expanded", () => {
    const expanded = expandSnippet("[$SELECTION]$0", "x$0y$SELECTIONz");
    expect(expanded.text).toBe("[x$0y$SELECTIONz]");
    expect(expanded.cursor).toBe(expanded.text.length);
  });

  it("uses only the first $0 as the cursor and removes later ones", () => {
    const expanded = expandSnippet("a$0b$0c");
    expect(expanded).toEqual({ text: "abc", cursor: 1 });
  });
});

describe("#471 loadSnippets", () => {
  it("reads snippet files in path order, skips unreadable / invalid ones and ignores binary", async () => {
    const files: Record<string, string> = {
      "snippets/a.txt": ";note 提示\n[NOTE]\n====\n$SELECTION\n====\n$0",
      "snippets/broken.adoc": ";broken\nbody",
      "snippets/plain.adoc": "= Plain",
      "snippets/image.png": "binary",
    };
    const vault = {
      getFiles: () => Object.keys(files).map(fileNode),
      getIndexableFiles: () => [] as FileNode[],
      read: async (p: string) => {
        if (p === "snippets/broken.adoc") throw new Error("read failed");
        if (!(p in files)) throw new Error("missing");
        return files[p];
      },
    };
    const snippets = await loadSnippets(vault as unknown as Vault);
    expect(snippets.map((s) => s.trigger)).toEqual(["note", "plain"]);
    expect(snippets[0].description).toBe("提示");
    expect(snippets[1].body).toBe("= Plain");
  });

  it("caches by mtime+size: unchanged files are not re-read, edits invalidate", async () => {
    const vault = await memoryVault({
      "snippets/a.txt": ";note old body\nold body",
      "notes/b.md": "= B",
    });
    let reads = 0;
    const rawRead = vault.read.bind(vault);
    (vault as unknown as { read: (p: string) => Promise<string> }).read = async (p: string) => {
      reads += 1;
      return rawRead(p);
    };

    const first = await loadSnippets(vault);
    expect(first.map((s) => s.body)).toEqual(["old body"]);
    expect(reads).toBe(1);

    // Same metadata → served from cache, zero re-reads.
    const second = await loadSnippets(vault);
    expect(second.map((s) => s.body)).toEqual(["old body"]);
    expect(reads).toBe(1);

    // Any vault change (modify emits vault:changed + file:modified) drops the
    // cache → the edited snippet is re-read on the next load.
    await vault.modify("snippets/a.txt", ";note newer body\nnewer body");
    const third = await loadSnippets(vault);
    expect(third.map((s) => s.body)).toEqual(["newer body"]);
    expect(reads).toBe(2);
  });

  it("re-validates mtime+size when no change events fire", async () => {
    const contents: Record<string, string> = { "snippets/a.txt": ";note old body\nold body" };
    const stats: Record<string, { mtime: number; size: number }> = {
      "snippets/a.txt": { mtime: 100, size: 23 },
    };
    let reads = 0;
    const vault = {
      getFiles: () =>
        Object.keys(contents).map((p) => ({ ...fileNode(p), mtime: stats[p].mtime, size: stats[p].size })),
      read: async (p: string) => {
        reads += 1;
        return contents[p];
      },
    };
    const first = await loadSnippets(vault as unknown as Vault);
    expect(first.map((s) => s.body)).toEqual(["old body"]);
    expect(reads).toBe(1);
    // Unchanged metadata → cache hit.
    await loadSnippets(vault as unknown as Vault);
    expect(reads).toBe(1);
    // Metadata bumped (no events) → re-read + new content.
    contents["snippets/a.txt"] = ";note newer body\nnewer body";
    stats["snippets/a.txt"] = { mtime: 200, size: 27 };
    const third = await loadSnippets(vault as unknown as Vault);
    expect(third.map((s) => s.body)).toEqual(["newer body"]);
    expect(reads).toBe(2);
  });

  it("does not cache metadata-less sources (re-reads every time)", async () => {
    const files: Record<string, string> = { "snippets/a.txt": "body" };
    let reads = 0;
    const vault = {
      getFiles: () => Object.keys(files).map(fileNode),
      read: async (p: string) => {
        reads += 1;
        return files[p];
      },
    };
    await loadSnippets(vault as unknown as Vault);
    await loadSnippets(vault as unknown as Vault);
    expect(reads).toBe(2);
  });
});

describe("#471 snippet folder excluded from indexing, templates unaffected", () => {
  it("excludes the snippet folder from getIndexableFiles() but keeps files openable", async () => {
    const vault = await memoryVault({
      "snippets/note.adoc": ";note 提示\n[NOTE]\n====\n$0\n====",
      "snippets/plain.txt": "body",
      "snippets/sub/deep.adoc": "deep",
      "snippets-extra/keep.adoc": "= Keep",
      "notes/a.adoc": "= A",
      "templates/meeting.adoc": "= Meeting",
    });
    const indexable = vault.getIndexableFiles().map((f) => f.path);
    expect(indexable).toContain("notes/a.adoc");
    expect(indexable).toContain("snippets-extra/keep.adoc");
    expect(indexable).toContain("templates/meeting.adoc");
    expect(indexable).not.toContain("snippets/note.adoc");
    expect(indexable).not.toContain("snippets/plain.txt");
    expect(indexable).not.toContain("snippets/sub/deep.adoc");
    expect(vault.getFiles().some((f) => f.path === "snippets/note.adoc")).toBe(true);
    expect(await vault.read("snippets/note.adoc")).toContain("$0");
  });

  it("keeps listTemplates() free of snippet files, even when nested under the template folder", async () => {
    const vault = await memoryVault({
      "templates/meeting.adoc": "= Meeting",
      "templates/snips/note.adoc": ";note\nbody",
      "snippets/foo.adoc": ";foo\nbody",
      "notes/a.adoc": "= A",
    });
    setTemplateFolder("templates");
    setSnippetFolder("snippets");
    // `templates/snips/note.adoc` is an ordinary template while the snippet folder is elsewhere
    expect(listTemplates(vault)?.map((t) => t.path)).toEqual([
      "templates/meeting.adoc",
      "templates/snips/note.adoc",
    ]);

    // once that folder is configured as the snippet folder, the picker drops it
    setSnippetFolder("templates/snips");
    expect(listTemplates(vault)?.map((t) => t.path)).toEqual(["templates/meeting.adoc"]);
  });
});

describe("#471 ; trigger + completion source", () => {
  const app = (files: Record<string, string>): GeodeApp => {
    const nodes = Object.keys(files).map(fileNode);
    return {
      vault: {
        getFiles: () => nodes,
        getIndexableFiles: () => [],
        read: async (p: string) => {
          if (!(p in files)) throw new Error("missing");
          return files[p];
        },
      },
    } as unknown as GeodeApp;
  };

  it("snippetTrigger fires on ; at line start or after whitespace only", () => {
    expect(snippetTrigger(";")).toEqual({ query: "" });
    expect(snippetTrigger(";no")).toEqual({ query: "no" });
    expect(snippetTrigger("hello ;note")).toEqual({ query: "note" });
    expect(snippetTrigger("hello\t;note")).toEqual({ query: "note" });
    expect(snippetTrigger("foo;note")).toBeNull();
    expect(snippetTrigger(";note ")).toBeNull();
    expect(snippetTrigger("[[foo ;note")).toBeNull();
    expect(snippetTrigger("[[foo]] ;note")).toEqual({ query: "note" });
  });

  it("ranks candidates by trigger and returns all for an empty query", () => {
    const snippets: Snippet[] = [
      { path: "snippets/src.adoc", trigger: "src", description: "源码", body: "" },
      { path: "snippets/note.adoc", trigger: "note", description: "提示", body: "" },
      { path: "snippets/note2.adoc", trigger: "note2", description: "", body: "" },
    ];
    expect(snippetCandidates(snippets, "").map((s) => s.trigger)).toEqual(["note", "note2", "src"]);
    expect(snippetCandidates(snippets, "no").map((s) => s.trigger)[0]).toBe("note");
    expect(snippetCandidates(snippets, "zzz")).toEqual([]);
  });

  it("offers matching ;triggers and expands the picked snippet with the cursor at $0", async () => {
    const source = snippetCompletionSource(
      app({
        "snippets/note.adoc": ";note 提示块\n[NOTE]\n====\n$0\n====",
        "snippets/src.adoc": ";src 源码\n[source,bash]\n----\n$0\n----",
      }),
    );
    const view = withView(";no", 3);
    try {
      const ctx = new CompletionContext(view.state, 3, true, view);
      const result = (await source(ctx)) as CompletionResult | null;
      expect(result).not.toBeNull();
      expect(result!.from).toBe(0);
      expect(result!.options.map((o) => o.label)).toEqual(["note"]);
      runApply(view, result!, "note", 3);
      expect(view.state.doc.toString()).toBe("[NOTE]\n====\n\n====");
      expect(view.state.selection.main.anchor).toBe("[NOTE]\n====\n".length);
    } finally {
      view.destroy();
    }
  });

  it("returns nothing without a ; trigger or when the snippet folder is empty", async () => {
    const source = snippetCompletionSource(app({ "snippets/note.adoc": ";note\nbody" }));
    const view = withView("plain text", 10);
    try {
      expect(await source(new CompletionContext(view.state, 10, true, view))).toBeNull();
    } finally {
      view.destroy();
    }
    const empty = snippetCompletionSource(app({ "notes/a.adoc": "= A" }));
    const view2 = withView(";no", 3);
    try {
      expect(await empty(new CompletionContext(view2.state, 3, true, view2))).toBeNull();
    } finally {
      view2.destroy();
    }
  });

  it("wraps the selected text at $SELECTION when a non-trigger selection is active", async () => {
    const source = snippetCompletionSource(
      app({ "snippets/note.adoc": ";note\n[NOTE]\n====\n$SELECTION\n====\n$0" }),
    );
    const view = withView(";noteimportant", 5, 14);
    try {
      const ctx = new CompletionContext(view.state, 5, true, view);
      const result = (await source(ctx)) as CompletionResult | null;
      expect(result).not.toBeNull();
      runApply(view, result!, "note", 5);
      expect(view.state.doc.toString()).toBe("[NOTE]\n====\nimportant\n====\n");
      expect(view.state.selection.main.anchor).toBe(view.state.doc.length);
    } finally {
      view.destroy();
    }
  });

  it("ignores a selection that overlaps the typed trigger", async () => {
    const source = snippetCompletionSource(
      app({ "snippets/note.adoc": ";note\n[$SELECTION]$0" }),
    );
    const view = withView(";note", 5, 0);
    try {
      const ctx = new CompletionContext(view.state, 5, true, view);
      const result = (await source(ctx)) as CompletionResult | null;
      expect(result).not.toBeNull();
      runApply(view, result!, "note", 5);
      expect(view.state.doc.toString()).toBe("[]");
      expect(view.state.selection.main.anchor).toBe(2);
    } finally {
      view.destroy();
    }
  });
});

describe("#471 templateFolder setting regression", () => {
  it("templateFolder still defaults to templates", () => {
    expect(templateFolder.get()).toBe("templates");
  });
});
