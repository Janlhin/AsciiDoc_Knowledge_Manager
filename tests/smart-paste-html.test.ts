// @vitest-environment jsdom
/**
 * Issue #394 — rich-text / HTML smart paste conversion.
 * Covers the shared sanitizer gate, target-format syntax (Markdown / AsciiDoc),
 * and the plain-text / unsupported-format fallback contract.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { convertHtmlToSyntax } from "@core/htmlToSyntax";

beforeEach(() => {
  localStorage.clear();
});

describe("HTML → Markdown conversion (#394)", () => {
  it("converts headings and paragraphs", () => {
    expect(convertHtmlToSyntax("<h1>Title</h1><h2>Sub</h2><p>Body</p>", "md")).toBe(
      "# Title\n\n## Sub\n\nBody",
    );
  });

  it("converts bold, italic, inline code and safe links", () => {
    expect(
      convertHtmlToSyntax(
        '<p>Hello <strong>bold</strong>, <em>italic</em>, <code>x</code> and <a href="https://example.com/a">Docs</a>.</p>',
        "md",
      ),
    ).toBe("Hello **bold**, *italic*, `x` and [Docs](https://example.com/a).");
  });

  it("converts bullet and ordered lists with nesting", () => {
    expect(
      convertHtmlToSyntax(
        "<ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul><ol><li>First</li><li>Second</li></ol>",
        "md",
      ),
    ).toBe("- One\n- Two\n  - Nested\n\n1. First\n2. Second");
  });

  it("converts fenced code blocks and preserves code whitespace", () => {
    expect(
      convertHtmlToSyntax(
        '<pre><code class="language-js">const a = 1;\n  const b = 2;</code></pre>',
        "md",
      ),
    ).toBe("```js\nconst a = 1;\n  const b = 2;\n```");
  });

  it("converts tables, blockquotes and horizontal rules", () => {
    const html =
      "<table><thead><tr><th>A</th><th>B</th></tr></thead>" +
      "<tbody><tr><td>1</td><td>2</td></tr></tbody></table>" +
      "<blockquote><p>Quote</p></blockquote><hr>";
    expect(convertHtmlToSyntax(html, "md")).toBe(
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n> Quote\n\n---",
    );
  });
});

describe("HTML → AsciiDoc conversion (#394)", () => {
  it("converts headings and paragraphs", () => {
    expect(convertHtmlToSyntax("<h1>Title</h1><h2>Sub</h2><p>Body</p>", "adoc")).toBe(
      "= Title\n\n== Sub\n\nBody",
    );
  });

  it("converts bold, italic, monospace and safe links", () => {
    expect(
      convertHtmlToSyntax(
        '<p>Hello <strong>bold</strong>, <em>italic</em>, <code>x</code> and <a href="https://example.com/a">Docs</a>.</p>',
        "adoc",
      ),
    ).toBe("Hello *bold*, _italic_, `x` and https://example.com/a[Docs].");
  });

  it("converts bullet and ordered lists with nesting", () => {
    expect(
      convertHtmlToSyntax(
        "<ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul><ol><li>First</li><li>Second</li></ol>",
        "adoc",
      ),
    ).toBe("* One\n* Two\n** Nested\n\n. First\n. Second");
  });

  it("converts source code blocks", () => {
    expect(
      convertHtmlToSyntax(
        '<pre><code class="language-js">const a = 1;\n  const b = 2;</code></pre>',
        "adoc",
      ),
    ).toBe("[source,js]\n----\nconst a = 1;\n  const b = 2;\n----");
  });

  it("converts tables, quotes and thematic breaks", () => {
    const html =
      "<table><thead><tr><th>A</th><th>B</th></tr></thead>" +
      "<tbody><tr><td>1</td><td>2</td></tr></tbody></table>" +
      "<blockquote><p>Quote</p></blockquote><hr>";
    expect(convertHtmlToSyntax(html, "adoc")).toBe(
      "|===\n|A|B\n\n|1|2\n|===\n\n[quote]\n____\nQuote\n____\n\n''''",
    );
  });
});

describe("shared sanitizer gate (#394)", () => {
  const hostile =
    '<script>alert(1)</script><p onclick="alert(1)">Hi</p>' +
    '<a href="javascript:alert(1)">Bad</a>' +
    '<a href="data:text/html,<script>alert(2)</script>">Data</a>' +
    '<iframe src="https://evil.test"></iframe>' +
    '<img src="https://evil.test/track.png">' +
    '<style>body{display:none}</style><link rel="stylesheet" href="https://evil.test/x.css">';

  it("never emits scripts, handlers, dangerous schemes or external resources (md)", () => {
    const out = convertHtmlToSyntax(hostile, "md") ?? "";
    expect(out).toContain("Hi");
    expect(out).toContain("Bad");
    expect(out).not.toMatch(/script|onclick|javascript:|iframe|evil\.test|<img/i);
  });

  it("never emits scripts, handlers, dangerous schemes or external resources (adoc)", () => {
    const out = convertHtmlToSyntax(hostile, "adoc") ?? "";
    expect(out).toContain("Hi");
    expect(out).not.toMatch(/script|onclick|javascript:|iframe|evil\.test|<img/i);
  });

  it("drops svg subtrees and keeps safe link schemes", () => {
    const out = convertHtmlToSyntax(
      '<svg onload="alert(1)"><script>alert(2)</script></svg>' +
        '<p><a href="mailto:a@b.test">Mail</a> <a href="https://ok.test">OK</a></p>',
      "md",
    );
    expect(out).toBe("[Mail](mailto:a@b.test) [OK](https://ok.test)");
  });
});

describe("degradation and plain-text zero regression (#394)", () => {
  it("returns null for plain-text-only HTML so CM default paste stays untouched", () => {
    expect(convertHtmlToSyntax("<p>just plain text</p>", "md")).toBeNull();
  });

  it("returns null for empty / whitespace-only / malformed input", () => {
    expect(convertHtmlToSyntax("", "md")).toBeNull();
    expect(convertHtmlToSyntax("   ", "adoc")).toBeNull();
    expect(convertHtmlToSyntax("<p>   </p>", "adoc")).toBeNull();
    expect(convertHtmlToSyntax("<div><span>unclosed", "md")).toBeNull();
  });

  it("returns null for formats other than adoc / md", () => {
    for (const format of ["rst", "djot", "txt"] as const) {
      expect(convertHtmlToSyntax("<h1>Title</h1>", format)).toBeNull();
    }
  });

  it("escapes pipe characters inside table cells", () => {
    expect(convertHtmlToSyntax("<table><tr><td>a|b</td><td>c</td></tr></table>", "adoc")).toContain("a\\|b");
    expect(convertHtmlToSyntax("<table><tr><td>a|b</td><td>c</td></tr></table>", "md")).toContain("a\\|b");
  });
});

describe("geode.pasteHtmlAsSyntax setting (#394)", () => {
  it("defaults to false and persists on change", async () => {
    vi.resetModules();
    const mod = await import("@core/appearance");
    expect(mod.pasteHtmlAsSyntax.get()).toBe(false);
    mod.setPasteHtmlAsSyntax(true);
    expect(mod.pasteHtmlAsSyntax.get()).toBe(true);
    expect(localStorage.getItem("geode.pasteHtmlAsSyntax")).toBe("true");
    mod.setPasteHtmlAsSyntax(false);
    expect(mod.pasteHtmlAsSyntax.get()).toBe(false);
    expect(localStorage.getItem("geode.pasteHtmlAsSyntax")).toBe("false");
  });
});
