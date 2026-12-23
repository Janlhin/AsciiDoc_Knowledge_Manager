// @vitest-environment jsdom
/**
 * Reading-view compliance: YAML frontmatter is metadata, never body content.
 * The reading view shows the PropertiesPanel for it (the live preview swaps
 * the block for the panel widget), so the raw YAML must not leak into the
 * rendered body as a setext heading + rule.
 */
import { describe, expect, it } from "vitest";
import { renderMarkdownToHtml } from "@core/markdown";

function dom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("reading view — YAML frontmatter is not body content", () => {
  const note = [
    "---",
    "title: 存在主义是一种人道主义",
    "author: 让-保罗·萨特",
    "---",
    "",
    "# Heading",
    "",
    "Body text.",
  ].join("\n");

  it("strips the frontmatter block from rendered HTML", () => {
    const html = renderMarkdownToHtml(note, () => null);
    expect(html).not.toContain("title:");
    expect(html).not.toContain("author:");
    expect(html).not.toContain("<hr");
    const host = dom(html);
    expect(host.querySelector("h2")).toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe("Heading");
    expect(host.textContent).toContain("Body text.");
  });

  it("keeps source line numbers stable for data-line (blanked, not removed)", () => {
    const html = renderMarkdownToHtml(note, () => null, { sourcePos: true });
    const h1 = dom(html).querySelector("h1");
    expect(h1?.getAttribute("data-line")).toBe("5");
  });
});