// @vitest-environment jsdom
/**
 * Issue #380 — smart xref completion (fuzzy + attribute aliases + anchors +
 * recently used / reference frequency + bounded popup + independent toggle).
 */
import type { CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adocCompletionEnabled,
  adocCompletionMaxItems,
  adocCompletionRankByRecent,
  clampAdocCompletionMaxItems,
  setAdocCompletionEnabled,
  setAdocCompletionMaxItems,
  setAdocCompletionRankByRecent,
  setAutoPairMarkdown,
} from "@core/appearance";
import { loadRecentXrefPaths, recordRecentXrefPath } from "@core/adocXrefMru";
import { Store } from "@core/store";
import type { NoteMetadata } from "@core/types";
import type { GeodeApp } from "@app/AppContext";
import {
  adocCompletionSource,
  fuzzyMatchRanges,
  type HighlightedCompletion,
} from "../src/features/editor/asciiDocAssists";

interface FakeFile {
  path: string;
  basename: string;
}

function file(path: string): FakeFile {
  return { path, basename: path.split("/").pop()!.replace(/\.[^.]+$/, "") };
}

function makeApp(
  files: FakeFile[],
  metas: Map<string, NoteMetadata> = new Map(),
  refs: readonly string[] = [],
): GeodeApp {
  const revision = new Store(0);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const metaByPath = new Map(metas);
  for (const f of files) {
    if (!metaByPath.has(f.path)) {
      metaByPath.set(f.path, {
        path: f.path,
        links: [],
        tags: [],
        headings: [],
        blocks: [],
        footnotes: [],
        footnoteRefs: [],
        aliases: [],
        contentLength: 0,
      });
    }
  }
  if (refs.length > 0) {
    metaByPath.set("Index.adoc", {
      path: "Index.adoc",
      links: refs.map((target) => ({
        target,
        from: 0,
        to: target.length,
        kind: "wikilink",
        sourceLine: 1,
      })),
      tags: [],
      headings: [],
      blocks: [],
      footnotes: [],
      footnoteRefs: [],
      aliases: [],
      contentLength: 0,
    });
  }
  return {
    vault: {
      vaultName: "test-vault",
      getIndexableFiles: () => files,
      getFiles: () => files,
      fileExists: (p: string) => byPath.has(p),
      tree: new Store(null),
    },
    metadata: {
      revision,
      getAll: () => [...metaByPath.values()],
      getMetadata: (p: string) => metaByPath.get(p),
      getAliasMap: () => new Map(),
      resolveLink: (target: string) => {
        const exact = byPath.get(target);
        if (exact) return exact.path;
        const base = target.split("/").pop()!.toLowerCase();
        return files.find((f) => f.basename.toLowerCase() === base)?.path ?? null;
      },
    },
    workspace: {
      propertiesInDocument: new Store("visible"),
      state: new Store({ modal: false }),
      revealTarget: new Store(null),
    },
    documents: { getActiveView: () => null, setActiveView: () => {} },
    events: { on: () => () => {} },
    plugins: { revision: new Store(0) },
  } as unknown as GeodeApp;
}

function completionAt(doc: string, path: string, app: GeodeApp, pos = doc.length) {
  const source = adocCompletionSource(app, () => path);
  return source({ state: EditorState.create({ doc }), pos } as Parameters<typeof source>[0]);
}

/** Highlight ranges returned by CM6 `getMatch` for one option. */
function rangesOf(res: CompletionResult, opt: HighlightedCompletion): number[] {
  return [...(res.getMatch?.(opt) ?? [])];
}

beforeEach(() => {
  localStorage.clear();
  setAutoPairMarkdown(true);
  setAdocCompletionEnabled(true);
  setAdocCompletionMaxItems(40);
  setAdocCompletionRankByRecent(true);
});

afterEach(() => {
  localStorage.clear();
  setAutoPairMarkdown(true);
  setAdocCompletionEnabled(true);
  setAdocCompletionMaxItems(40);
  setAdocCompletionRankByRecent(true);
});

describe("adocCompletionEnabled (#380)", () => {
  it("defaults to true, persists its settings and is decoupled from autoPairMarkdown", () => {
    expect(adocCompletionEnabled.get()).toBe(true);
    expect(adocCompletionMaxItems.get()).toBe(40);
    expect(adocCompletionRankByRecent.get()).toBe(true);
    expect(clampAdocCompletionMaxItems(5)).toBe(10);
    expect(clampAdocCompletionMaxItems(999)).toBe(200);
    expect(clampAdocCompletionMaxItems(Number.NaN)).toBe(40);

    setAdocCompletionEnabled(false);
    setAdocCompletionMaxItems(75);
    setAdocCompletionRankByRecent(false);
    expect(localStorage.getItem("geode.adocCompletionEnabled")).toBe("false");
    expect(localStorage.getItem("geode.adocCompletionMaxItems")).toBe("75");
    expect(localStorage.getItem("geode.adocCompletionRankByRecent")).toBe("false");
    expect(adocCompletionEnabled.get()).toBe(false);
    expect(adocCompletionMaxItems.get()).toBe(75);
    expect(adocCompletionRankByRecent.get()).toBe(false);

    setAdocCompletionEnabled(true);
    setAdocCompletionMaxItems(40);
    setAdocCompletionRankByRecent(true);
  });

  it("keeps completion working with autoPairMarkdown off and turns it off with the independent switch", () => {
    const app = makeApp([file("Guides/Blueprint.adoc")]);
    setAutoPairMarkdown(false);
    expect(completionAt("xref:Blue", "Index.adoc", app)?.options.length).toBe(1);
    expect(completionAt(":to", "Index.adoc", app)?.options.some((o) => o.label === "toc")).toBe(true);

    setAdocCompletionEnabled(false);
    expect(completionAt("xref:Blue", "Index.adoc", app)).toBeNull();
    expect(completionAt(":to", "Index.adoc", app)).toBeNull();
    expect(completionAt("xref:Blue", "Index.md", app)).toBeNull();
  });
});

describe("fuzzy xref matching and bounded popup (#380)", () => {
  it("converts fuzzy indices into highlight ranges", () => {
    const ranges = fuzzyMatchRanges("blue", "Blueprint");
    expect(ranges.length % 2).toBe(0);
    expect(ranges[1]).toBeGreaterThan(ranges[0]);
    expect(ranges.join(",")).toBe("0,4");
  });

  it("fuzzy-matches xref:blue and returns highlight ranges for matched fragments", () => {
    const app = makeApp([
      file("Guides/Blueprint.adoc"),
      file("Notes/blue-notes.adoc"),
      file("Notes/Unrelated.adoc"),
    ]);
    const res = completionAt("xref:blue", "Index.adoc", app);
    expect(res).not.toBeNull();
    expect(res!.filter).toBe(false);
    const labels = res!.options.map((o) => o.label);
    expect(labels).toContain("Blueprint");
    expect(labels).toContain("blue-notes");
    expect(labels).not.toContain("Unrelated");

    const opt = res!.options.find((o) => o.label === "Blueprint") as HighlightedCompletion;
    const ranges = rangesOf(res!, opt);
    expect(ranges.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < ranges.length; i += 2) {
      const chunk = (opt.displayLabel ?? opt.label).slice(ranges[i], ranges[i + 1]).toLowerCase();
      expect("blue").toContain(chunk[0]);
    }
    expect(res!.options[0]).toMatchObject({ apply: expect.stringMatching(/\]$/) });
  });

  it("caps candidates at 40 by default and honours 10–200 configuration on a 647-file vault", () => {
    const files = Array.from({ length: 647 }, (_, i) => file(`Docs/Doc ${String(i).padStart(3, "0")}.adoc`));
    const app = makeApp(files);
    expect(completionAt("xref:a", "Index.adoc", app)?.options).toHaveLength(40);

    setAdocCompletionMaxItems(10);
    expect(completionAt("xref:a", "Index.adoc", app)?.options).toHaveLength(10);

    setAdocCompletionMaxItems(999);
    expect(completionAt("xref:a", "Index.adoc", app)?.options).toHaveLength(200);
    expect(completionAt("xref:a", "Index.md", app)).toBeNull();
  });
});

describe("attribute aliases and anchors (#380)", () => {
  it("suggests declared adocAttributes for xref:{", () => {
    const metas = new Map<string, NoteMetadata>();
    metas.set("Index.adoc", {
      path: "Index.adoc",
      links: [],
      tags: [],
      headings: [],
      blocks: [],
      footnotes: [],
      footnoteRefs: [],
      aliases: [],
      contentLength: 0,
      adocAttributes: { spec: "Guides/Spec.adoc", "chapter-ref": "chapter.adoc" },
    });
    const app = makeApp([file("Index.adoc")], metas);
    const res = completionAt("xref:{sp", "Index.adoc", app);
    expect(res?.options.map((o) => o.label)).toContain("spec");
    expect(res?.options.find((o) => o.label === "spec")).toMatchObject({
      detail: "Guides/Spec.adoc",
      apply: "spec}]",
    });
    expect(res?.from).toBe("xref:{".length);

    const closed = completionAt("xref:{sp]", "Index.adoc", app, "xref:{sp".length);
    expect(closed?.options.find((o) => o.label === "spec")?.apply).toBe("spec}");
    expect(completionAt("xref:{", "Index.adoc", app)?.options.length).toBe(2);
  });

  it("suggests anchors of the target file for xref:file.adoc#", () => {
    const metas = new Map<string, NoteMetadata>();
    metas.set("Guides/Start.adoc", {
      path: "Guides/Start.adoc",
      links: [],
      tags: [],
      headings: [],
      blocks: [],
      footnotes: [],
      footnoteRefs: [],
      aliases: [],
      contentLength: 0,
      anchors: [
        { id: "intro", from: 0, line: 3, kind: "explicit", exact: false },
        { id: "usage", from: 10, line: 9, kind: "block", exact: false },
        { id: "maybe", from: 20, line: 12, kind: "explicit", exact: false, conditional: true },
      ],
    });
    const app = makeApp([file("Guides/Start.adoc")], metas);
    const res = completionAt("xref:Guides/Start.adoc#", "Index.adoc", app);
    expect(res?.options.map((o) => o.label)).toEqual(["intro", "usage"]);
    expect(res?.options[0]).toMatchObject({ apply: "intro]", detail: "Guides/Start.adoc" });
    expect(res?.from).toBe("xref:Guides/Start.adoc#".length);

    const fuzzy = completionAt("xref:Guides/Start.adoc#int", "Index.adoc", app);
    expect(fuzzy?.options.map((o) => o.label)).toEqual(["intro"]);
    expect(rangesOf(fuzzy!, fuzzy!.options[0] as HighlightedCompletion)).toEqual([0, 3]);
  });
});

describe("recent / reference-frequency ranking (#380)", () => {
  it("floats recently opened and frequently referenced targets to the top", () => {
    const files = [file("Alpha.adoc"), file("Beta.adoc"), file("Gamma.adoc")];
    const app = makeApp(files, new Map(), ["Gamma.adoc", "Gamma.adoc", "Gamma.adoc"]);
    recordRecentXrefPath("test-vault", "Beta.adoc");

    const ranked = completionAt("xref:a", "Index.adoc", app)!;
    expect(ranked.options.map((o) => o.label)).toEqual(["Beta", "Gamma", "Alpha"]);

    setAdocCompletionRankByRecent(false);
    const fuzzyOnly = completionAt("xref:a", "Index.adoc", app)!;
    expect(fuzzyOnly.options[0].label).not.toBe("Beta");
  });

  it("maintains a bounded per-vault MRU of recent xref paths", () => {
    expect(loadRecentXrefPaths("test-vault")).toEqual([]);
    recordRecentXrefPath("test-vault", "Alpha.adoc");
    recordRecentXrefPath("test-vault", "Beta.adoc");
    recordRecentXrefPath("test-vault", "Alpha.adoc");
    expect(loadRecentXrefPaths("test-vault")).toEqual(["Alpha.adoc", "Beta.adoc"]);
    for (let i = 0; i < 120; i++) recordRecentXrefPath("test-vault", `Doc${i}.adoc`);
    expect(loadRecentXrefPaths("test-vault").length).toBeLessThanOrEqual(100);
  });
});
