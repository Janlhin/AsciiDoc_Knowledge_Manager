// @vitest-environment jsdom
// @vitest-environment jsdom
/**
 * F-02 regression: Markdown rendered HTML must pass the second DOMPurify
 * gate at the common render exit. markdown-it's `html:false` + validateLink
 * is the first gate; this strips any raw tag, inline handler or dangerous URL
 * scheme that ever slips through (a plugin rule, or a markdown-it regression).
 *
 * Legitimate Markdown output must survive: paragraphs/headings, emphasis,
 * code, safe external links, task-list checkboxes, mermaid/math/tag
 * placeholders and vault image embeds (data-* hydration attributes kept).
 */
import { describe, expect, it } from "vitest";
import { renderMarkdownToHtml } from "@core/markdown";
import { normalizeAttributeUrl, sanitizeHtml } from "@core/htmlSanitize";

function dom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("F-02 — shared sanitizer against raw XSS payloads", () => {
  it("strips script / iframe / object / embed / form / interactive tags", () => {
    const clean = sanitizeHtml(
      `<script>window.__xss = 1</script>` +
        `<iframe src="javascript:alert(1)"></iframe>` +
        `<object data="javascript:alert(1)"></object>` +
        `<embed src="javascript:alert(1)">` +
        `<form action="javascript:alert(1)"><button>go</button></form>` +
        `<select><option>x</option></select><textarea>y</textarea>`,
    );
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("<iframe");
    expect(clean).not.toContain("<object");
    expect(clean).not.toContain("<embed");
    expect(clean).not.toContain("<form");
    expect(clean).not.toContain("<button");
    expect(clean).not.toContain("<select");
    expect(clean).not.toContain("<textarea");
  });

  it("removes inline event handlers on img/svg and downgrades dangerous href/src", () => {
    const clean = sanitizeHtml(
      `<img src="photo.png" onerror="alert(1)" alt="p">` +
        `<svg onload="alert(1)"><rect/></svg>` +
        `<a href="javascript:alert(1)">click</a>` +
        `<a href="JaVaScRiPt:alert(1)">click</a>` +
        `<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg">` +
        `<video poster="file:///etc/passwd"></video>`,
    );
    const host = dom(clean);
    expect(host.querySelector("img")?.hasAttribute("onerror") ?? false).toBe(false);
    expect(host.querySelector("svg")?.hasAttribute("onload") ?? false).toBe(false);
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(a.getAttribute("href")).toBe("#");
    }
    expect(host.querySelector('img[alt="svg"]')?.getAttribute("src")).toBe("#");
    expect(host.querySelector("video")?.getAttribute("poster")).toBe("#");
    expect(clean).not.toMatch(/javascript:/i);
  });

  it("drops <style> tags and inline style attributes", () => {
    const clean = sanitizeHtml(
      "<style>body{position:fixed!important}</style>" +
        '<p style="position:fixed;z-index:9999;background:red">styled</p>',
    );
    expect(clean).not.toContain("<style");
    expect(dom(clean).querySelector("p")?.hasAttribute("style")).toBe(false);
  });
});

describe("VP6 — sanitizer scheme allowlist matches the live-preview gate", () => {
  it("keeps tel: anchors allowed by the shared SAFE_URL_SCHEMES", () => {
    const clean = sanitizeHtml(
      `<a href="tel:+15551234567">call</a>` +
        `<a href="TEL:+15551234567">call upper</a>`,
    );
    const host = dom(clean);
    const links = Array.from(host.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "tel:+15551234567",
      "TEL:+15551234567",
    ]);
  });

  it("still downgrades javascript: and data:text/html targets to #", () => {
    const clean = sanitizeHtml(
      `<a href="javascript:alert(1)">evil</a>` +
        `<a href="data:text/html;base64,PHY=">evil data</a>`,
    );
    const host = dom(clean);
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(a.getAttribute("href")).toBe("#");
    }
  });

  it("normalizes entity / control-confused tel: through normalizeAttributeUrl", () => {
    expect(normalizeAttributeUrl("&#116;el:+15551234567", "href")).toBe(
      "tel:+15551234567",
    );
    expect(normalizeAttributeUrl("\tTEL:+15551234567", "href")).toBe(
      "TEL:+15551234567",
    );
    expect(normalizeAttributeUrl("javascript:alert(1)", "href")).toBeNull();
    expect(
      normalizeAttributeUrl("data:text/html,<script>alert(1)</script>", "href"),
    ).toBeNull();
  });
});

describe("F-02 — Markdown render exit sanitization", () => {
  it("neutralizes javascript: hrefs emitted by the Markdown renderer", () => {
    const html = renderMarkdownToHtml(
      "[evil](javascript:alert(1))\n\n[other](JaVaScRiPt:alert(1))",
      () => null,
    );
    const host = dom(html);
    // Every clickable anchor keeps a safe href; no script/data/file scheme
    // survives as an attribute value.
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(a.getAttribute("href") ?? "").not.toMatch(
        /^(?:javascript|vbscript|data|file|blob|about):/i,
      );
    }
    expect(html).not.toMatch(
      /href\s*=\s*"[^"]*(?:javascript|vbscript|data:|file:|blob:|about:)/i,
    );
  });

  it("keeps a safe external link with target/rel intact", () => {
    const html = renderMarkdownToHtml("[site](https://example.com/page)", () => null);
    const anchor = dom(html).querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://example.com/page");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener");
  });

  it("preserves paragraphs, headings, emphasis and code", () => {
    const html = renderMarkdownToHtml(
      "# Title\n\nA paragraph with **bold**, *italic* and `code`.\n",
      () => null,
    );
    const host = dom(html);
    expect(host.querySelector("h1")?.textContent).toBe("Title");
    expect(host.querySelector("p")?.textContent).toContain("bold");
    expect(host.querySelector("strong")).not.toBeNull();
    expect(host.querySelector("em")).not.toBeNull();
    expect(host.querySelector("code")?.textContent).toBe("code");
  });

  it("keeps the task-list checkbox input (legitimate Markdown output)", () => {
    const html = renderMarkdownToHtml("- [ ] unfinished\n- [x] done\n", () => null);
    const host = dom(html);
    const boxes = Array.from(host.querySelectorAll("input.task-checkbox"));
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.hasAttribute("checked")).toBe(false);
    expect(boxes[1]?.getAttribute("checked")).not.toBeNull();
  });

  it("keeps mermaid / math / tag hydration placeholders with their data attributes", () => {
    const html = renderMarkdownToHtml(
      "```mermaid\ngraph TD; A-->B\n```\n\nInline $E=mc^2$ here.\n\nSee #readme today.",
      () => null,
    );
    const host = dom(html);
    const mermaid = host.querySelector(".geode-mermaid");
    expect(mermaid).not.toBeNull();
    expect(mermaid?.getAttribute("data-mermaid")).toContain("A-->B");
    const math = host.querySelector(".geode-math");
    expect(math).not.toBeNull();
    expect(math?.getAttribute("data-math")).toBe("E=mc^2");
    const pill = host.querySelector(".tag-pill");
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute("data-tag")).toBe("readme");
  });

  it("does not leak an inline HTML img onerror typed into the Markdown source", () => {
    const html = renderMarkdownToHtml("Text <img src=\"x.png\" onerror=\"alert(1)\"> end.\n", () => null);
    const host = dom(html);
    // The raw tag is escaped to inert text; no real img element carries an
    // inline handler after the second gate.
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(host.querySelector("img")?.hasAttribute("onerror") ?? false).toBe(false);
  });

  it("keeps a vault image embed placeholder and its embed path", () => {
    const html = renderMarkdownToHtml("![photo](assets/photo.png)\n", () => null);
    const img = dom(html).querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("assets/photo.png");
    expect(img?.getAttribute("alt")).toBe("photo");
  });
});
