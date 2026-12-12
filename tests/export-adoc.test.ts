// @vitest-environment jsdom
/**
 * A1: single-note `.adoc` export / print goes through the AsciiDoc pipeline.
 *
 *  - headings / tables / code blocks render as real HTML tags (no bare `=`
 *    source text leaking into the fragment);
 *  - local `image::` references are inlined as data: URIs; a missing/unreadable
 *    image keeps its alt text and gets a visible failed-placeholder class;
 *  - in-app xref links are neutralized in the read-only export (no live
 *    `data-target`, inert pointer events);
 *  - the exported fragment carries no script / inline handler / javascript: URL;
 *  - the standalone wrapper and the Markdown export path stay byte-stable.
 */
import { describe, expect, it } from "vitest";
import {
  buildStandaloneHtml,
  inlineAdocImages,
  noteTitle,
  stripAppLinks,
} from "@features/export/export";
import { renderAsciiDocForExport } from "@core/asciidoctorPreview";
import type { GeodeApp } from "@app/AppContext";

function makeApp(files: Record<string, string>, binaries: Record<string, Uint8Array>): GeodeApp {
  return {
    vault: {
      fileExists: (p: string) => p in files || p in binaries,
      readBinary: async (p: string) => {
        const b = binaries[p];
        if (b === undefined) throw new Error(`missing binary ${p}`);
        return b;
      },
    },
    metadata: {
      resolveAttachment: () => null,
    },
  } as unknown as GeodeApp;
}

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

describe("A1 adoc export rendering", () => {
  it("renders heading / table / code block as real HTML tags", async () => {
    const source = [
      "= Document Title",
      "",
      "== Section One",
      "",
      "[cols=\"2,1\"]",
      "|====",
      "| A | B",
      "| 1 | 2",
      "|====",
      "",
      "----",
      "code line",
      "----",
      "",
    ].join("\n");
    const html = await renderAsciiDocForExport(source, { forceInPage: true });
    expect(html).toContain("<h1");
    expect(html).toContain("<h2");
    expect(html).toContain("<table");
    expect(html).toContain("<pre");
    expect(html).not.toContain("= Document Title");
  });

  it("inlines a local image as a data URI and keeps alt + placeholder on failure", async () => {
    const app = makeApp({ "guide.adoc": "" }, { "logo.png": PNG_BYTES });
    const withImage = await inlineAdocImages(
      app,
      "guide.adoc",
      '<img src="logo.png" alt="Logo">',
    );
    const img = new DOMParser().parseFromString(withImage, "text/html").querySelector("img")!;
    expect(img.getAttribute("src")?.startsWith("data:image/png;base64,")).toBe(true);
    expect(img.getAttribute("alt")).toBe("Logo");

    const broken = await inlineAdocImages(
      app,
      "guide.adoc",
      '<img src="ghost.png" alt="Missing figure">',
    );
    const brokenImg = new DOMParser().parseFromString(broken, "text/html").querySelector("img")!;
    expect(brokenImg.classList.contains("geode-embed-failed")).toBe(true);
    expect(brokenImg.getAttribute("alt")).toBe("Missing figure");
    expect(brokenImg.getAttribute("src")).toBe("ghost.png");
  });

  it("neutralizes in-app links in the read-only export", () => {
    const html = stripAppLinks(
      '<a class="internal-link" data-target="other.adoc" data-subpath="sec" href="#">See other</a>',
    );
    const anchor = new DOMParser().parseFromString(html, "text/html").querySelector("a")!;
    expect(anchor.hasAttribute("data-target")).toBe(false);
    expect(anchor.hasAttribute("data-subpath")).toBe(false);
    expect(anchor.getAttribute("href")).toBe("#");
    expect(anchor.classList.contains("geode-export-inert")).toBe(true);
    expect(anchor.textContent).toBe("See other");
  });

  it("keeps external and intra-page anchors untouched", () => {
    const html = stripAppLinks(
      '<a href="https://example.com/x">ext</a><a href="#intro">anchor</a>',
    );
    const anchors = Array.from(new DOMParser().parseFromString(html, "text/html").querySelectorAll("a"));
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/x",
      "#intro",
    ]);
    expect(anchors.every((a) => !a.classList.contains("geode-export-inert"))).toBe(true);
  });

  it("exports no script, inline handler or javascript: URL", async () => {
    const source = "= Poc\n\npass:[<a href='javascript:alert(1)'>click</a>]\n";
    const html = await renderAsciiDocForExport(source, { forceInPage: true });
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/\son\w+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
  });

  it("sanitizes a ++++ passthrough block on the export path as well", async () => {
    const source = [
      "= Poc",
      "",
      "++++",
      "<script>alert(1)</script><iframe src='javascript:alert(2)'></iframe>",
      "++++",
      "",
    ].join("\n");
    const html = await renderAsciiDocForExport(source, { forceInPage: true });
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
    expect(html).not.toMatch(/\son\w+\s*=/i);
    const host = new DOMParser().parseFromString(html, "text/html").body;
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(/^(javascript|vbscript|data|file|blob|about):/i.test(a.getAttribute("href") ?? "")).toBe(false);
    }
  });

  it("strips the .adoc extension from the note title", () => {
    expect(noteTitle("docs/guide.adoc")).toBe("guide");
    expect(noteTitle("note.md")).toBe("note");
  });

  it("standalone wrapper keeps the body verbatim and disables task checkboxes", () => {
    const out = buildStandaloneHtml({ title: "T", bodyHtml: '<p>hi <input type="checkbox" class="task-checkbox" disabled></p>' });
    expect(out).toContain("<title>T</title>");
    expect(out).toContain('<p>hi ');
    expect(out).toContain('class="task-checkbox" disabled');
    expect(out.startsWith("<!doctype html>")).toBe(true);
  });
});
