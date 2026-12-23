// @vitest-environment jsdom
/**
 * Reading-view compliance: raw inline HTML is part of CommonMark
 * (markdown-it html:true, matching Obsidian's reading view). Anchor spans
 * like <span id="ch-1"></span> must render so [x](#ch-1) TOC links have a
 * target, and HTML comments must stay invisible. The DOMPurify gate still
 * strips unsafe HTML.
 */
import { describe, expect, it } from "vitest";
import { renderMarkdownToHtml } from "@core/markdown";

function dom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("reading view — raw HTML passthrough (CommonMark)", () => {
  const note = [
    '## <span id="ch-1"></span>〇 篇题与版本说明',
    "",
    "<!-- ch.1 -->",
    "",
    "- [〇 篇题与版本说明](#ch-1)",
  ].join("\n");

  it("renders inline anchor spans so same-document links have a target", () => {
    const host = dom(renderMarkdownToHtml(note, () => null));
    expect(host.querySelector("h2 span#ch-1")).not.toBeNull();
    expect(host.querySelector("h2")?.textContent).toBe("〇 篇题与版本说明");
    expect(host.textContent).not.toContain("<span");
    expect(host.querySelector('a[href="#ch-1"]')?.textContent).toBe("〇 篇题与版本说明");
  });

  it("keeps HTML comments invisible", () => {
    const html = renderMarkdownToHtml(note, () => null);
    expect(html).not.toContain("<!--");
    expect(dom(html).textContent).not.toContain("<!--");
  });

  it("still sanitizes raw HTML through the DOMPurify gate", () => {
    const html = renderMarkdownToHtml(
      '<img src="x.png" onerror="alert(1)">\n\n<script>window.__x = 1</script>',
      () => null,
    );
    expect(html).not.toMatch(/onerror/i);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("window.__x");
  });
});