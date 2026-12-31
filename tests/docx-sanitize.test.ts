// @vitest-environment jsdom
/**
 * DOCX preview sanitizer.
 *
 * mammoth converts an untrusted .docx into HTML but does not sanitize it, so
 * these tests pin the gate that stands between the worker output and
 * `dangerouslySetInnerHTML`: scripts/iframes/SVG are dropped, event handlers and
 * `javascript:` links are stripped, unknown tags are unwrapped, and inline
 * raster images survive while SVG data URIs do not.
 */
import { describe, expect, it } from "vitest";
import { sanitizeDocxHtml } from "@features/attachment/docxSanitize";

describe("sanitizeDocxHtml", () => {
  it("keeps the semantic tags mammoth emits", () => {
    const html =
      "<h1>Title</h1><p>Hello <strong>bold</strong> <em>italic</em></p>" +
      "<ul><li>one</li></ul><table><tbody><tr><td>cell</td></tr></tbody></table>";
    const out = sanitizeDocxHtml(html);
    expect(out).toContain("<h1>Title</h1>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<li>one</li>");
    expect(out).toContain("<td>cell</td>");
  });

  it("drops script, iframe and svg instead of unwrapping them", () => {
    const out = sanitizeDocxHtml(
      '<p>a</p><script>alert(1)</script><iframe src="https://evil.test"></iframe>' +
        '<svg onload="alert(1)"><circle /></svg><p>b</p>',
    );
    expect(out).not.toContain("<script");
    expect(out).not.toContain("alert(1)");
    expect(out).not.toContain("<iframe");
    expect(out).not.toContain("<svg");
    expect(out).toContain("<p>a</p>");
    expect(out).toContain("<p>b</p>");
  });

  it("strips event handlers and javascript: / vbscript: links", () => {
    const out = sanitizeDocxHtml(
      '<p onclick="evil()">x</p>' +
        '<a href="javascript:alert(1)">js</a>' +
        '<a href="java\tscript:alert(2)">tab</a>' +
        '<a href="JaVaScRiPt:alert(3)">case</a>' +
        '<img src="vbscript:msgbox" alt="v">',
    );
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("evil()");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("script:");
    expect(out).not.toContain("vbscript:");
  });

  it("keeps inline raster images (how mammoth embeds pictures) but rejects SVG data URIs", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    const svg = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const out = sanitizeDocxHtml(`<p><img src="${png}" alt="pic"></p><img src="${svg}">`);
    expect(out).toContain(png);
    expect(out).not.toContain("svg+xml");
  });

  it("keeps relative and https links, unwraps unknown tags, drops comments", () => {
    const out = sanitizeDocxHtml(
      '<!--[if gte vml 1]><p>x</p><![endif]-->' +
        '<p><a href="https://example.com">web</a> <a href="notes/a.md">rel</a></p>' +
        '<custom-tag>keep me</custom-tag>',
    );
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('href="notes/a.md"');
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("<custom-tag");
    expect(out).toContain("keep me");
  });

  it("survives empty input", () => {
    expect(sanitizeDocxHtml("")).toBe("");
  });

  it("rejects protocol-relative //host and \\host URLs even with whitespace or control chars", () => {
    const out = sanitizeDocxHtml(
      '<a href="//evil.example">slash</a>' +
        '<a href="\\\\evil.example">backslash</a>' +
        '<a href="/\\evil.example">mixed1</a>' +
        '<a href="\\/evil.example">mixed2</a>' +
        '<a href="/\t/evil.example">tab</a>' +
        '<a href=" / \\\\evil.example">spaces</a>' +
        '<a href="\\\\\t\\\\evil.example">bs-tab</a>' +
        '<img src="//evil.example/x.png" alt="ext">' +
        '<img src="\\\\evil.example\\x.png" alt="ext2">',
    );
    expect(out).not.toContain("evil.example");
    expect(out).toContain(">slash<");
    expect(out).toContain(">backslash<");
    expect(out).toContain('alt="ext"');
    expect(out).toContain('alt="ext2"');
  });

  it("keeps same-origin relative paths and anchors, and restricts img src to same-origin or raster data", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    const out = sanitizeDocxHtml(
      '<a href="/notes/a.md">root</a>' +
        '<a href="./a.md">dot</a>' +
        '<a href="../a.md">dotdot</a>' +
        '<a href="#section">anchor</a>' +
        '<a href="">empty</a>' +
        '<a href="mailto:a@b.test">mail</a>' +
        `<img src="${png}" alt="inline">` +
        '<img src="/media/a.png" alt="root-img">' +
        '<img src="./media/b.png" alt="rel-img">' +
        '<img src="https://evil.example/x.png" alt="remote-img">' +
        '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg-img">',
    );
    expect(out).toContain('href="/notes/a.md"');
    expect(out).toContain('href="./a.md"');
    expect(out).toContain('href="../a.md"');
    expect(out).toContain('href="#section"');
    expect(out).toContain('href=""');
    expect(out).toContain('href="mailto:a@b.test"');
    expect(out).toContain(png);
    expect(out).toContain('src="/media/a.png"');
    expect(out).toContain('src="./media/b.png"');
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("svg+xml");
    expect(out).toContain('alt="remote-img"');
    expect(out).toContain('alt="svg-img"');
  });
});
