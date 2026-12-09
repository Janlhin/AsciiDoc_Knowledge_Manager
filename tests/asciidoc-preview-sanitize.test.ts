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

  it("blocks non-http(s)/mailto URL schemes (vbscript, data:text, file, blob, about)", () => {
    const clean = sanitizeAsciiDocHtml(
      `<a href="vbscript:msgbox(1)">vb</a>` +
        `<a href="data:text/html,<script>alert(1)</script>">data-html</a>` +
        `<a href="file:///etc/passwd">file</a>` +
        `<a href="blob:uuid">blob</a>` +
        `<a href="about:blank">about</a>` +
        `<img src="file:///etc/passwd" alt="f">`,
    );
    const host = asDom(clean);
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(a.getAttribute("href")).toBe("#");
    }
    expect(host.querySelector("img")!.getAttribute("src")).toBe("#");
  });

  it("removes <style> tags and strips inline style attributes", () => {
    const clean = sanitizeAsciiDocHtml(
      "<style>body{position:fixed!important}</style>" +
        '<p style="position:fixed;z-index:9999;background:red">styled</p>',
    );
    expect(clean).not.toContain("<style");
    const host = asDom(clean);
    expect(host.querySelector("p")!.hasAttribute("style")).toBe(false);
  });

  it("blocks SVG data-URI images and on* handlers on SVG", () => {
    const clean = sanitizeAsciiDocHtml(
      `<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg-img">` +
        `<svg onload="alert(1)"><rect/></svg>`,
    );
    const host = asDom(clean);
    expect(host.querySelector("img")!.getAttribute("src")).toBe("#");
    expect(host.querySelector("svg")?.hasAttribute("onload") ?? false).toBe(false);
  });

  it("restrict mode drops the <svg> element entirely; default keeps it", () => {
    const markup = "<svg><rect/></svg><p>text</p>";
    const relaxed = asDom(sanitizeAsciiDocHtml(markup));
    expect(relaxed.querySelector("svg")).not.toBeNull();
    const restricted = asDom(sanitizeAsciiDocHtml(markup, { restrict: true }));
    expect(restricted.querySelector("svg")).toBeNull();
    expect(restricted.querySelector("p")?.textContent).toBe("text");
  });

  it("neutralizes formaction and poster URL schemes", () => {
    const clean = sanitizeAsciiDocHtml(
      `<button formaction="javascript:alert(1)">go</button>` +
        `<video poster="file:///etc/passwd"></video>`,
    );
    expect(clean).not.toMatch(/javascript:/i);
    // Button/input carrying formaction are forbidden elements, so no
    // formaction attribute survives anywhere in the fragment.
    expect(clean).not.toMatch(/formaction/i);
    const host = asDom(clean);
    expect(host.querySelector("video")?.getAttribute("poster")).toBe("#");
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
