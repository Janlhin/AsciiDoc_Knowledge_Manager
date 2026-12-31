// @vitest-environment jsdom
/**
 * Issue #425: a YAML frontmatter closing fence is a line that equals exactly
 * `---` (or `...`) after removing trailing whitespace — never a `\n---`
 * prefix match. Markdown horizontal rules `----` / `---abc` in the body must
 * not swallow the note's body into frontmatter.
 */
import { describe, expect, it } from "vitest";
import { parseFrontmatter, parseNote } from "@core/metadata";
import { buildSetProperty, canCreatePropertiesBlock, parseProperties } from "@core/properties";
import { renderMarkdownToHtml } from "@core/markdown";
import { getFrontMatterInfo } from "@compat/obsidian/util";
import { MetadataCache } from "@compat/obsidian/metadata";

describe("issue #425 — core metadata / index", () => {
  for (const rule of ["----", "---abc", " ---", "---  trailing"]) {
    it(`does not close frontmatter on ${JSON.stringify(rule)}`, () => {
      const doc = ["---", "title: Real", rule, "# Title", "[[Target]]", "#alpha", "# After", "#beta"].join("\n");
      expect(parseFrontmatter(doc)).toBeNull();
      const meta = parseNote("a.md", doc);
      expect(meta.frontmatter).toBeUndefined();
      expect(meta.headings.map((h) => h.text)).toEqual(["Title", "After"]);
      expect(meta.links.map((l) => l.target)).toEqual(["Target"]);
      expect(meta.tags.map((t) => t.tag)).toEqual(["alpha", "beta"]);
    });
  }

  it("closes on exact --- / ... with trailing spaces and CRLF", () => {
    for (const fence of ["---", "---  ", "---\r", "...", "... \r"]) {
      const doc = ["---", "title: Real", fence, "", "# Body"].join("\r\n");
      const fm = parseFrontmatter(doc);
      expect(fm?.fields.title, fence).toBe("Real");
      expect(doc.slice(fm!.to).trim(), fence).toBe("# Body");
      expect(parseNote("a.md", doc).headings.map((h) => h.text)).toEqual(["Body"]);
    }
  });
});

describe("issue #425 — core properties (20k cap)", () => {
  it("ignores ---- / ---abc and allows creating a properties block", () => {
    const doc = ["---", "note", "----", "# Heading", "---abc"].join("\n");
    expect(parseProperties(doc)).toBeNull();
    expect(canCreatePropertiesBlock(doc)).toBe(true);
    const edit = buildSetProperty(doc, "title", "Real");
    expect(edit).not.toBeNull();
    expect(doc.slice(edit!.from, edit!.to) + edit!.insert).toContain("title: Real");
  });

  it("closes on exact --- / ... with trailing whitespace (LF)", () => {
    for (const fence of ["---", "---  ", "..."]) {
      const doc = ["---", "title: Real", fence, "Body"].join("\n");
      const props = parseProperties(doc);
      expect(props?.entries.map((e) => [e.key, e.value]), fence).toEqual([["title", "Real"]]);
      expect(doc.slice(props!.to), fence).toBe("Body");
    }
  });

  it("closes on a CRLF --- line and sets to right after it", () => {
    const doc = ["---", "title: Real", "---  \r", "Body"].join("\r\n");
    const props = parseProperties(doc);
    expect(props).not.toBeNull();
    expect(doc.slice(props!.to)).toBe("Body");
  });

  it("keeps the 20k prefix boundary: a close beyond 20k is not a properties block", () => {
    const padding = "x".repeat(20_010);
    const doc = ["---", `title: ${padding}`, "---", "Body"].join("\n");
    expect(parseProperties(doc)).toBeNull();
    // metadata.parseFrontmatter has no cap — canCreatePropertiesBlock must agree it exists
    expect(parseFrontmatter(doc)?.fields.title).toBe(padding);
    expect(canCreatePropertiesBlock(doc)).toBe(false);
    expect(buildSetProperty(doc, "new", "value")).toBeNull();
  });
});

describe("issue #425 — reading view", () => {
  it("does not treat ---- / ---abc as a frontmatter close", () => {
    const doc = ["---", "title: Real", "----", "# Heading", "Body text."].join("\n");
    const html = renderMarkdownToHtml(doc, () => null);
    expect(html).toContain("title: Real");
    expect(html).toContain("Heading");
    expect(html).toContain("Body text.");
  });

  it("strips frontmatter closed by --- / ... and keeps data-line aligned", () => {
    for (const fence of ["---", "---  \r", "..."]) {
      const doc = ["---", "title: Real", fence, "", "# Heading", "Body text."].join("\r\n");
      const html = renderMarkdownToHtml(doc, () => null, { sourcePos: true });
      expect(html, fence).not.toContain("title:");
      expect(html, fence).toContain('data-line="5"');
      expect(html, fence).toContain("Body text.");
    }
  });
});

describe("issue #425 — compat getFrontMatterInfo", () => {
  it("returns exists:false on ---- / ---abc / leading-space fence", () => {
    for (const rule of ["----", "---abc", " ---"]) {
      const doc = ["---", "title: Real", rule, "Body"].join("\n");
      expect(getFrontMatterInfo(doc), rule).toEqual({
        exists: false,
        frontmatter: "",
        from: 0,
        to: 0,
        contentStart: 0,
      });
    }
  });

  it("returns exact bounds for --- / ... with trailing whitespace", () => {
    for (const fence of ["---", "---  \r", "..."]) {
      const doc = ["---", "title: Real", fence, "Body"].join("\r\n");
      const info = getFrontMatterInfo(doc);
      expect(info.exists, fence).toBe(true);
      expect(info.frontmatter, fence).toContain("title: Real");
      expect(info.frontmatter, fence).not.toContain(fence.trimEnd());
      expect(doc.slice(info.contentStart), fence).toBe("Body");
    }
  });

  it("keeps a YAML multiline scalar line starting with ---xxx intact", () => {
    const doc = ["---", 'text: "start', '---abc end"', "---", "Body"].join("\n");
    const info = getFrontMatterInfo(doc);
    expect(info.exists).toBe(true);
    expect(info.frontmatter).toContain("---abc end");
    expect(doc.slice(info.contentStart)).toBe("Body");
  });
});

describe("issue #425 — compat typedFrontmatter", () => {
  function cacheOf(doc: string): MetadataCache {
    const meta = parseNote("a.md", doc);
    const handle = {
      metadata: { getMetadata: (path: string) => (path === "a.md" ? meta : undefined) },
      vault: { readCached: (path: string) => (path === "a.md" ? doc : undefined) },
    } as unknown as ConstructorParameters<typeof MetadataCache>[0];
    return new MetadataCache(handle, {} as ConstructorParameters<typeof MetadataCache>[1]);
  }

  it("keeps a YAML block scalar starting with ---xxx intact", () => {
    const doc = ["---", "count: 5", "text: |", "  ---abc", "  tail", "---", "Body"].join("\n");
    const cache = cacheOf(doc);
    expect(cache.getCache("a.md")?.frontmatter).toEqual({ count: 5, text: "---abc\ntail\n" });
  });

  it("does not close on ---- / ---abc when no real fence follows", () => {
    const doc = ["---", "count: 5", "----", "---abc"].join("\n");
    expect(cacheOf(doc).getCache("a.md")?.frontmatter).toBeUndefined();
  });
});
