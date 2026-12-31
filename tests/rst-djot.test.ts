// @vitest-environment jsdom
/**
 * Issue #266: optional reStructuredText / Djot core closure.
 *
 * Covers: unified metadata parsing, real sanitized HTML rendering, three-state
 * reference verdicts, index dispatch, editor lexers and folding, and the
 * invariance of `.adoc` default / `.md` CommonMark+GFM behavior.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { MetadataIndex, parseDocument } from "@core/metadata";
import { formatOfPath, isIndexable, RESOLVE_EXTENSIONS, stripDocExtension } from "@core/parsers/indexable";
import { parseRst, renderRstToHtml } from "@core/parsers/rst";
import { parseDjot, renderDjotToHtml } from "@core/parsers/djot";
import { isRstDjotPath, renderRstDjotPreview } from "@core/rstDjotPreview";
import { buildReferenceReport } from "@core/referenceReport";
import { isEditableTextPath } from "@core/attachments";
import { scanRstLine, scanDjotLine, initialRstDjotState } from "@features/editor/rstDjotLanguage";
import { collectRstDjotHeadings, foldRstDjotSection } from "@features/editor/folding";
import type { Vault } from "@core/types";

function htmlDom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

function makeIndex(files: Record<string, string>): MetadataIndex {
  const nodes = Object.entries(files).map(([path, content]) => {
    const name = path.split("/").pop() ?? path;
    const dot = name.lastIndexOf(".");
    return {
      kind: "file" as const,
      path,
      name,
      basename: dot > 0 ? name.slice(0, dot) : name,
      extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
      size: content.length,
      mtime: 1,
    };
  });
  const vault = {
    getFiles: () => nodes,
    getIndexableFiles: () => nodes.filter((n) => isIndexable(n.path)),
    read: async (p: string) => files[p] ?? "",
    getVaultPath: () => "C:\\FakeVault",
    fileExists: (p: string) => p in files,
  } as unknown as Vault;
  const index = new MetadataIndex(vault, new EventBus());
  return index;
}

describe("indexable set, format dispatch and .adoc default invariance", () => {
  it("includes rst/djot in the index and resolve extension list", () => {
    expect(isIndexable("notes/a.rst")).toBe(true);
    expect(isIndexable("notes/a.djot")).toBe(true);
    expect(isIndexable("notes/a.RST")).toBe(true);
    expect(isIndexable("assets/pic.png")).toBe(false);
    expect(stripDocExtension("notes/a.rst")).toBe("notes/a");
    expect(stripDocExtension("notes/a.djot")).toBe("notes/a");
    expect(RESOLVE_EXTENSIONS).toEqual([".adoc", ".rst", ".djot", ".md", ".txt"]);
    expect(formatOfPath("a.adoc")).toBe("adoc");
    expect(formatOfPath("a.md")).toBe("md");
    expect(formatOfPath("a.rst")).toBe("rst");
    expect(formatOfPath("a.djot")).toBe("djot");
    expect(formatOfPath("a.txt")).toBe("txt");
    expect(isRstDjotPath("a.rst")).toBe(true);
    expect(isRstDjotPath("a.djot")).toBe(true);
    expect(isRstDjotPath("a.adoc")).toBe(false);
    expect(isEditableTextPath("a.djot")).toBe(true);
  });

  it("dispatches parseDocument by format rather than non-adoc ⇒ Markdown", () => {
    const rst = parseDocument("a.rst", "Title\n=====\n\n*bold*");
    expect(rst.headings).toEqual([{ level: 1, text: "Title", from: 0 }]);
    const djot = parseDocument("a.djot", "= Title\n\n*bold*");
    expect(djot.headings).toEqual([{ level: 1, text: "Title", from: 0 }]);
    // .adoc still parses with AsciiDoc semantics, .md still with Markdown semantics
    const adoc = parseDocument("a.adoc", "= Title\n\nxref:Other.adoc[]");
    expect(adoc.headings).toEqual([{ level: 1, text: "Title", from: 0 }]);
    expect(adoc.links[0]?.syntax).toBe("xref");
    const md = parseDocument("a.md", "# Title\n\n[[Other]]");
    expect(md.links[0]?.kind).toBe("wikilink");
    const txt = parseDocument("a.txt", "# Not a heading");
    expect(txt.headings).toEqual([]);
  });
});

describe("RST metadata and HTML rendering", () => {
  const src = [
    "===========",
    "Main Title",
    "===========",
    "",
    "Sub Title",
    "---------",
    "",
    "A **strong** and *em* word with ``literal`` and `role`:code`.",
    "",
    ".. _my-anchor:",
    ".. _external: https://example.com",
    "",
    "See `ADKM <ADKM.rst>`_ and `external`_ and `missing`_.",
    "",
    ".. code-block:: python",
    "   print('<script>alert(1)</script>')",
    "",
    ".. note:: Important",
    "   Body with *emphasis*.",
    "",
    "Text with a footnote [1]_.",
    "",
    ".. [1] Footnote body.",
  ].join("\n");

  it("extracts headings, emphasis, links, anchors, code and footnotes", () => {
    const meta = parseRst("guide.rst", src);
    expect(meta.headings.map((h) => [h.level, h.text])).toEqual([
      [1, "Main Title"],
      [2, "Sub Title"],
    ]);
    expect(meta.anchors.map((a) => a.id)).toEqual(["my-anchor"]);
    expect(meta.anchors.every((a) => a.exact)).toBe(true);
    expect(meta.links.map((l) => l.target)).toEqual(["ADKM.rst"]);
    expect(meta.links[0]?.from).toBe(src.indexOf("`ADKM <ADKM.rst>`_"));
    expect(meta.footnotes.map((f) => [f.id, f.content])).toEqual([["1", "Footnote body."]]);
    expect(meta.footnoteRefs.map((r) => r.id)).toEqual(["1"]);
    expect(meta.contentLength).toBe(src.length);
  });

  it("renders real HTML with headings, directives, code and footnotes", () => {
    const html = renderRstToHtml(src);
    const dom = htmlDom(html);
    expect(dom.querySelector("h1")?.textContent).toBe("Main Title");
    expect(dom.querySelector("h2")?.textContent).toBe("Sub Title");
    expect(dom.querySelector("strong")?.textContent).toBe("strong");
    expect(dom.querySelector("em")?.textContent).toBe("em");
    expect(dom.querySelector("code")?.textContent).toContain("literal");
    expect(dom.querySelector("pre code")?.textContent).toContain("print");
    expect(dom.querySelector(".rst-directive-note")?.textContent).toContain("Important");
    expect(dom.querySelector(".footnotes-list")?.textContent).toContain("Footnote body.");
    expect(dom.querySelector("a.external-link")?.getAttribute("href")).toBe("https://example.com");
    expect(dom.querySelector(".footnote-ref")).not.toBeNull();
  });
});

describe("Djot metadata and HTML rendering", () => {
  const src = [
    "= Title {#top}",
    "",
    ":id=intro",
    ":class=lead",
    "Hello *strong* and _em_ and `code`.",
    "",
    "== Second",
    "",
    "See [Guide](Guide.djot) and [ref][d] and [^note].",
    "",
    "[d]: https://example.com",
    "[^note]: Footnote detail.",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "> Quoted line",
  ].join("\n");

  it("extracts headings, attributes, links, anchors and footnotes", () => {
    const meta = parseDjot("notes.djot", src);
    expect(meta.headings.map((h) => [h.level, h.text])).toEqual([
      [1, "Title"],
      [2, "Second"],
    ]);
    expect(meta.anchors.map((a) => a.id)).toEqual(["top", "intro"]);
    expect(meta.anchors.every((a) => a.exact)).toBe(true);
    expect(meta.links.map((l) => l.target)).toEqual(["Guide.djot"]);
    expect(meta.links[0]?.from).toBe(src.indexOf("[Guide](Guide.djot)"));
    expect(meta.footnotes.map((f) => [f.id, f.content])).toEqual([["note", "Footnote detail."]]);
    expect(meta.footnoteRefs.map((r) => r.id)).toEqual(["note"]);
  });

  it("renders real HTML from the same parser", () => {
    const html = renderDjotToHtml(src);
    const dom = htmlDom(html);
    expect(dom.querySelector("h1#top")?.textContent).toBe("Title");
    expect(dom.querySelector("p#intro.lead")?.textContent).toContain("strong");
    expect(dom.querySelector("strong")?.textContent).toBe("strong");
    expect(dom.querySelector("em")?.textContent).toBe("em");
    expect(dom.querySelector("pre code.language-ts")?.textContent).toBe("const x = 1;");
    expect(dom.querySelector("blockquote")?.textContent).toContain("Quoted line");
    expect(dom.querySelector(".footnotes-list")?.textContent).toContain("Footnote detail.");
    expect(dom.querySelector("a.external-link")?.getAttribute("href")).toBe("https://example.com");
  });

  it("supports shared preview entry point", () => {
    expect(htmlDom(renderRstDjotPreview("= Hi", "a.djot")).querySelector("h1")?.textContent).toBe("Hi");
    expect(htmlDom(renderRstDjotPreview("Hi\n==", "a.rst")).querySelector("h1")?.textContent).toBe("Hi");
    expect(renderRstDjotPreview("# hi", "a.md")).toBe("");
  });
});

describe("issue #431: repeated footnote references", () => {
  const cases = [
    {
      path: "repeat.rst",
      src: [
        "First [1]_, second [1]_, third [1]_ and [2]_.",
        "",
        ".. [1] Alpha.",
        ".. [2] Beta.",
      ].join("\n"),
    },
    {
      path: "repeat.djot",
      src: [
        "First [^1], second [^1], third [^1] and [^2].",
        "",
        "[^1]: Alpha.",
        "[^2]: Beta.",
      ].join("\n"),
    },
  ] as const;

  for (const { path, src } of cases) {
    it(`resolves every reference of a repeated footnote in ${path}`, () => {
      const dom = htmlDom(renderRstDjotPreview(src, path));
      const refs = Array.from(dom.querySelectorAll<HTMLAnchorElement>("a.footnote-link"));
      const items = Array.from(dom.querySelectorAll<HTMLLIElement>("li.footnote-item"));
      expect(refs.map((a) => a.getAttribute("data-footnote"))).toEqual(["1", "1", "1", "2"]);
      expect(items).toHaveLength(2);

      // Every inline reference must jump to the existing footer item for its number.
      const hrefs = refs.map((a) => a.getAttribute("href") ?? "");
      for (const href of hrefs) {
        expect(href.startsWith("#")).toBe(true);
        const target = dom.querySelector(href);
        expect(target).not.toBeNull();
        expect(target?.classList.contains("footnote-item")).toBe(true);
      }
      expect(new Set(hrefs.slice(0, 3)).size).toBe(1);
      expect(hrefs[3]).not.toBe(hrefs[0]);

      // Distinct inline anchors and valid backrefs to the first reference.
      expect(new Set(refs.map((a) => a.id)).size).toBe(refs.length);
      const backrefs = Array.from(dom.querySelectorAll<HTMLAnchorElement>("a.footnote-backref"));
      expect(backrefs).toHaveLength(2);
      for (const backref of backrefs) {
        const href = backref.getAttribute("href") ?? "";
        expect(dom.querySelector(href)?.classList.contains("footnote-link")).toBe(true);
      }
    });

    it(`keeps footnote DOM ids unique across separate ${path} renders`, () => {
      const a = htmlDom(renderRstDjotPreview(src, path));
      const b = htmlDom(renderRstDjotPreview(src, path));
      for (const selector of ["a.footnote-link", "li.footnote-item"]) {
        const ids = [
          ...Array.from(a.querySelectorAll(selector)).map((el) => el.id),
          ...Array.from(b.querySelectorAll(selector)).map((el) => el.id),
        ];
        expect(new Set(ids).size).toBe(ids.length);
      }
    });
  }
});

describe("HTML sanitization", () => {
  it("rejects malicious tags, event handlers and javascript: URLs in both formats", () => {
    for (const [src, path] of [
      ["<script>alert(1)</script>\n====\n\n<img src=x onerror=alert(1)>\n\n`bad <javascript:alert(1)>`_", "a.rst"],
      ["= <script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))", "a.djot"],
    ] as const) {
      const html = renderRstDjotPreview(src, path);
      const dom = htmlDom(html);
      expect(dom.querySelector("script")).toBeNull();
      expect(dom.querySelector("img")).toBeNull();
      expect(dom.querySelectorAll("[onerror]").length).toBe(0);
      for (const a of Array.from(dom.querySelectorAll("a"))) {
        expect(a.getAttribute("href") ?? "#").not.toMatch(/javascript:/i);
      }
    }
  });
});

describe("three-state reference checking", () => {
  it("keeps resolved / broken / unresolved distinct across RST and Djot", async () => {
    const files: Record<string, string> = {
      "Note.rst": [
        "Note",
        "====",
        "",
        ".. _target-1:",
        ".. _Other.djot: Other.djot",
        ".. _Ghost.djot: Ghost.djot",
        ".. _Unresolved: {{attr}}",
        "",
        "See `Other.djot`_ and `Ghost.djot`_ and `Unresolved`_.",
      ].join("\n"),
      "Other.djot": "= Other {#target-1}\n\nSee [Note.rst](Note.rst#missing-anchor) and [Note.rst](Note.rst#target-1).",
    };
    const index = makeIndex(files);
    await index.rebuildAll();
    const notes = Object.entries(files).map(([path, content]) => ({
      path,
      content,
      meta: index.getMetadata(path)!,
    }));
    const report = buildReferenceReport(notes, {
      resolveByKind: (link, from) => index.resolveByKind(link, from),
      files: Object.keys(files),
    });
    const by = (path: string, target: string) =>
      report.entries.find((e) => e.path === path && e.target === target);

    expect(by("Note.rst", "Other.djot")?.status).toBe("resolved");
    expect(by("Note.rst", "Ghost.djot")?.status).toBe("broken");
    expect(by("Note.rst", "{{attr}}")?.status).toBe("unresolved");
    expect(by("Other.djot", "Note.rst#target-1")?.status).toBe("resolved");
    expect(by("Other.djot", "Note.rst#missing-anchor")?.status).toBe("anchor-missing");
    expect(report.byFormat.rst).toBeGreaterThan(0);
    expect(report.byFormat.djot).toBeGreaterThan(0);
    expect(report.byStatus.broken).toBeGreaterThan(0);
    expect(report.byStatus.resolved).toBeGreaterThan(0);
  });

  it("resolves explicit .rst and .djot targets via MetadataIndex", async () => {
    const index = makeIndex({ "a.rst": "A\n=", "b.djot": "= B", "c.md": "# C" });
    await index.rebuildAll();
    expect(index.resolveLink("a.rst", "b.djot")).toBe("a.rst");
    expect(index.resolveLink("b.djot", "a.rst")).toBe("b.djot");
    expect(index.resolveLink("a", "b.djot")).toBe("a.rst");
    expect(index.resolveLink("b", "c.md")).toBe("b.djot");
  });
});

describe("editor scanners and folding", () => {
  it("tokenizes RST underlines, directives, roles and footnotes", () => {
    const underline = scanRstLine("=====");
    expect(underline.tokens.some((tk) => tk.type === "underline")).toBe(true);
    const dir = scanRstLine(".. code-block:: python");
    expect(dir.tokens.some((tk) => tk.type === "directive")).toBe(true);
    expect(dir.state.inLiteral).toBe(true);
    const code = scanRstLine("   print(1)", dir.state);
    expect(code.tokens.some((tk) => tk.type === "code")).toBe(true);
    const inline = scanRstLine("`text`:code and [1]_ and `A <A.rst>`_");
    const types = inline.tokens.map((tk) => tk.type);
    expect(types).toContain("role");
    expect(types).toContain("footnote");
    expect(types).toContain("link");
  });

  it("tokenizes RST overline-delimited titles with a heading token", () => {
    const over = scanRstLine("===========");
    expect(over.tokens.map((tk) => tk.type)).toEqual(["underline"]);
    expect(over.state.expectTitle).toBe(true);
    const title = scanRstLine("Main Title", over.state);
    expect(title.tokens).toEqual([{ type: "heading", from: 0, to: "Main Title".length, level: 1 }]);
    expect(title.state.expectTitle).toBe(false);
    const under = scanRstLine("===========", title.state);
    expect(under.tokens.map((tk) => tk.type)).toEqual(["underline"]);
    expect(under.state.expectTitle).toBe(false);

    // Underline-only titles and blank lines must not arm a false heading.
    const plain = scanRstLine("Sub Title");
    const subUnder = scanRstLine("---------", plain.state);
    expect(subUnder.state.expectTitle).toBe(false);
    const blank = scanRstLine("", over.state);
    expect(blank.state.expectTitle).toBe(false);
    expect(scanRstLine("Body paragraph", blank.state).tokens.some((tk) => tk.type === "heading")).toBe(false);
  });

  it("tokenizes Djot headings, attributes, links, anchors and footnotes", () => {
    const heading = scanDjotLine("== Section {#sec}");
    expect(heading.tokens.find((tk) => tk.type === "heading")?.level).toBe(2);
    expect(heading.tokens.some((tk) => tk.type === "anchor")).toBe(true);
    expect(scanDjotLine(":id=intro").tokens.some((tk) => tk.type === "attr")).toBe(true);
    const inline = scanDjotLine("[A](A.djot) [^1] *strong*");
    const types = inline.tokens.map((tk) => tk.type);
    expect(types).toContain("link");
    expect(types).toContain("footnote");
    expect(types).toContain("strong");
    const open = scanDjotLine("```ts", initialRstDjotState());
    expect(open.state.inCode).toBe(true);
    const code = scanDjotLine("const a = 1;", open.state);
    expect(code.tokens.some((tk) => tk.type === "code")).toBe(true);
    expect(scanDjotLine("```", code.state).state.inCode).toBe(false);
  });

  it("folds RST and Djot sections", () => {
    const rst = "Title\n=====\n\nBody\n\nSub\n---\n\nMore";
    const rstHeadings = collectRstDjotHeadings(rst, "rst");
    expect(rstHeadings.map((h) => [h.line, h.level])).toEqual([[0, 1], [5, 2]]);
    expect(foldRstDjotSection(rst, 0, "rst")).not.toBeNull();
    const djot = "= Title\n\nBody\n\n== Sub\n\nMore";
    expect(collectRstDjotHeadings(djot, "djot").map((h) => [h.line, h.level])).toEqual([[0, 1], [4, 2]]);
    expect(foldRstDjotSection(djot, 0, "djot")?.to).toBeGreaterThan(0);
  });
});

describe("issue #432: RST footnote definition continuation lines", () => {
  it("does not duplicate continuation lines as body paragraphs", () => {
    const src = ".. [1] 首行\n   续行";
    const meta = parseRst("fn.rst", src);
    expect(meta.footnotes.map((f) => [f.id, f.content])).toEqual([["1", "首行 续行"]]);
    const dom = htmlDom(renderRstToHtml(src));
    const bodyText = Array.from(dom.querySelectorAll("p"))
      .filter((p) => !p.closest(".footnotes-list"))
      .map((p) => p.textContent)
      .join("\n");
    expect(bodyText).not.toContain("续行");
  });

  it("consumes multiple continuation lines while keeping following paragraphs", () => {
    const src = [
      "Text [1]_.",
      "",
      ".. [1] First line.",
      "   Second line.",
      "    Third line.",
      "",
      "Following paragraph.",
    ].join("\n");
    const meta = parseRst("fn.rst", src);
    expect(meta.footnotes).toHaveLength(1);
    expect(meta.footnotes[0]?.content).toBe("First line. Second line. Third line.");
    const dom = htmlDom(renderRstToHtml(src));
    expect(dom.querySelector(".footnotes-list")?.textContent).toContain("First line. Second line. Third line.");
    const bodyParagraphs = Array.from(dom.querySelectorAll("p"))
      .filter((p) => !p.closest(".footnotes-list"))
      .map((p) => p.textContent);
    expect(bodyParagraphs).toEqual(["Text [1].", "Following paragraph."]);
  });
});
