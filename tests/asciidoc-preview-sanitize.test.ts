// @vitest-environment jsdom
/**
 * Issue #31 regression: AsciiDoc preview used to sanitize with regexes that
 * only matched double-quoted `href="javascript:..."`. Asciidoctor's raw HTML
 * passthrough emits single-quoted / unquoted attributes, so the link survived
 * and executed script in the app page context when clicked.
 */
import { describe, expect, it, vi } from "vitest";
import { renderAsciiDocPreview, sanitizeAsciiDocHtml } from "@core/asciidoctorPreview";

const BYPASSES = [
  {
    name: "single-quoted javascript:",
    html: `<div class="paragraph"><p><a href='javascript:alert(1)'>click me</a></p></div>`,
  },
  {
    name: "unquoted javascript:",
    html: `<div class="paragraph"><p><a href=javascript:alert(1)>click me</a></p></div>`,
  },
  {
    name: "mixed-case scheme",
    html: `<div class="paragraph"><p><a href="JaVaScRiPt:alert(1)">click me</a></p></div>`,
  },
  {
    name: "hex entity-encoded scheme",
    html: `<div class="paragraph"><p><a href="&#x6a;avascript:alert(1)">click me</a></p></div>`,
  },
  {
    name: "whitespace/tab-prefixed scheme",
    html: `<div class="paragraph"><p><a href=" \tjava\nscript:alert(1)">click me</a></p></div>`,
  },
  {
    name: "double-encoded entity",
    html: `<div class="paragraph"><p><a href="&amp;#x6a;avascript:alert(1)">click me</a></p></div>`,
  },
  {
    name: "entity colon in scheme",
    html: `<div class="paragraph"><p><a href="javascript&colon;alert(1)">click me</a></p></div>`,
  },
];

function asDom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("issue #31 — AsciiDoc preview link sanitization", () => {
  it.each(BYPASSES)("neutralizes $name", ({ html }) => {
    const clean = sanitizeAsciiDocHtml(html);
    expect(clean).not.toMatch(/javascript:/i);
    const anchor = asDom(clean).querySelector("a");
    expect(anchor).not.toBeNull();
    expect(anchor!.getAttribute("href")).toBe("#");
    expect(anchor!.textContent).toBe("click me");
  });

  it("removes scripts, iframes and inline event handlers", () => {
    const clean = sanitizeAsciiDocHtml(
      `<script>window.__xss = 1</script>` +
        `<iframe src="javascript:alert(1)"></iframe>` +
        `<p onclick="window.__xss = 1">text</p>` +
        `<object data="javascript:alert(1)"></object>`,
    );
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("<iframe");
    expect(clean).not.toContain("<object");
    expect(clean).not.toMatch(/\son\w+\s*=/i);
  });

  it("does not execute script when the sanitized fragment is inserted and clicked", () => {
    const alertSpy = vi.fn();
    vi.stubGlobal("alert", alertSpy);
    const host = asDom(sanitizeAsciiDocHtml(`<a href='javascript:alert(1)'>click</a>`));
    document.body.appendChild(host);
    host.querySelector("a")!.click();
    expect(alertSpy).not.toHaveBeenCalled();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("keeps safe external and anchor links untouched", () => {
    const clean = sanitizeAsciiDocHtml(
      `<a href="https://example.com/a?b=1&amp;c=2">https</a>` +
        `<a href="http://example.com">http</a>` +
        `<a href="mailto:a@example.com">mail</a>` +
        `<a href="#intro">anchor</a>`,
    );
    const anchors = Array.from(asDom(clean).querySelectorAll("a"));
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/a?b=1&c=2",
      "http://example.com",
      "mailto:a@example.com",
      "#intro",
    ]);
    expect(anchors.every((a) => !a.classList.contains("internal-link"))).toBe(true);
  });

  it("rewrites vault-local xrefs into internal links on the DOM", () => {
    const clean = sanitizeAsciiDocHtml(`<a href="Foo.adoc#intro">foo</a>`);
    const anchor = asDom(clean).querySelector("a")!;
    expect(anchor.classList.contains("internal-link")).toBe(true);
    expect(anchor.getAttribute("data-target")).toBe("Foo.adoc");
    expect(anchor.getAttribute("data-subpath")).toBe("intro");
    expect(anchor.getAttribute("href")).toBe("#");
  });

  it("downgrades dangerous src/xlink:href values as well", () => {
    const clean = sanitizeAsciiDocHtml(
      `<img src="JaVaScRiPt:alert(1)" alt="x">` +
        `<svg><a xlink:href="&#x6a;avascript:alert(1)">svg</a></svg>`,
    );
    const host = asDom(clean);
    expect(host.querySelector("img")!.getAttribute("src")).toBe("#");
    expect(host.querySelector("svg a")!.getAttribute("xlink:href")).toBe("#");
  });

  it("neutralizes the real pass:[...] payload through the full renderer", async () => {
    const source = "= Poc\n\npass:[<a href='javascript:alert(1)'>click me</a>]\n";
    const { html } = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
    });
    expect(html).not.toMatch(/javascript:/i);
    expect(asDom(html).querySelector("a")!.getAttribute("href")).toBe("#");
  });
});
