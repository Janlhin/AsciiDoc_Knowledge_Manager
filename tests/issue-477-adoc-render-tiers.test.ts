// @vitest-environment jsdom
/**
 * Issue #477 — AsciiDoc diagram / math render tiers + header render attributes.
 *
 * Pins:
 *  - document-header render attributes are whitelisted (no `:include-dir:` /
 *    `:imagesdir:` / `:icons: image` escapes) and gated by the
 *    `adkm.asciidoctor.respectHeaderAttributes` setting (default OFF);
 *  - header attributes participate in the preview cache key;
 *  - `[source,mermaid]` becomes a `.geode-mermaid` placeholder that reuses the
 *    existing hydration pass;
 *  - `[stem]` (latexmath) becomes a `.geode-math` placeholder that reuses the
 *    existing KaTeX hydration pass (block + inline);
 *  - `[plantuml,svg]` degrades to a local source placeholder; no automatic
 *    network request, only an explicit render button wired at hydration time;
 *  - include warnings still ride back on the preview result for the warning bar.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ADOC_HEADER_ATTRIBUTE_NAMES,
  buildAdocAttributes,
  extractAdocHeaderAttributes,
} from "@core/asciidoctorAttributes";
import {
  RESPECT_HEADER_ATTRIBUTES_KEY,
  respectHeaderAttributes,
  setRespectHeaderAttributes,
} from "@core/adocRenderSettings";
import {
  clearPreviewCache,
  getPreviewCacheStats,
  renderAsciiDocForExport,
  renderAsciiDocPreview,
} from "@core/asciidoctorPreview";
import {
  PLANTUML_ROLE,
  annotatePlantUmlBlocks,
  transformAdocRenderBlocks,
} from "@core/adocRenderBlocks";
import { hydratePlantUml } from "@features/editor/plantumlRender";
import { IncludeWarningBar } from "@features/editor/IncludeWarningBar";
import { setLocale } from "@core/i18n";

function parse(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, "text/html").body;
}

beforeEach(() => {
  localStorage.clear();
  setRespectHeaderAttributes(false);
  clearPreviewCache();
  setLocale("en");
});

describe("issue #477 — AsciiDoc header render attribute whitelist", () => {
  it("extracts only whitelisted render attributes from the document header", () => {
    const source = [
      "= Doc",
      ":toc:",
      ":toclevels: 3",
      ":toc-title: Custom TOC",
      ":sectnums:",
      ":sectnumlevels: 2",
      ":sectanchors:",
      ":sectlinks:",
      ":icons: font",
      ":stem: latexmath",
      ":include-dir: /etc",
      ":imagesdir: ../secret",
      ":showtitle: false",
      ":outfilesuffix: .html",
      "",
      ":toc: left",
      ":sectnums: none",
    ].join("\n");
    const attrs = extractAdocHeaderAttributes(source);
    expect(attrs).toEqual({
      toc: "",
      toclevels: "3",
      "toc-title": "Custom TOC",
      sectnums: "",
      sectnumlevels: "2",
      sectanchors: "true",
      sectlinks: "true",
      icons: "font",
      stem: "latexmath",
    });
    expect(attrs).not.toHaveProperty("include-dir");
    expect(attrs).not.toHaveProperty("imagesdir");
    expect(attrs).not.toHaveProperty("showtitle");
    expect(attrs).not.toHaveProperty("outfilesuffix");
  });

  it("rejects unsafe or unsupported values for whitelisted names", () => {
    const source = [
      "= Doc",
      ":icons: image",
      ":stem: asciimath",
      ":toc: https://evil.example/",
      ":toclevels: 9",
      ":sectnumlevels: 0",
      ":sectanchors: maybe",
      ":include-dir: /etc",
      "",
      "body",
    ].join("\n");
    expect(extractAdocHeaderAttributes(source)).toEqual({});
  });

  it("keeps the whitelist narrow and excludes path/include escape attributes", () => {
    expect([...ADOC_HEADER_ATTRIBUTE_NAMES].sort()).toEqual(
      [
        "icons",
        "sectanchors",
        "sectlinks",
        "sectnumlevels",
        "sectnums",
        "stem",
        "toc",
        "toc-title",
        "toclevels",
      ].sort(),
    );
    expect(ADOC_HEADER_ATTRIBUTE_NAMES).not.toContain("include-dir");
    expect(ADOC_HEADER_ATTRIBUTE_NAMES).not.toContain("imagesdir");
  });

  it("merges header attributes in buildAdocAttributes without letting them clobber captions or unsafe keys", () => {
    const merged = buildAdocAttributes("en", {
      toc: "",
      "toc-title": "TOC",
      sectnums: "all",
      icons: "image",
      "include-dir": "/tmp",
      "note-caption": "Hacked",
    });
    expect(merged.toc).toBe("");
    expect(merged["toc-title"]).toBe("TOC");
    expect(merged.sectnums).toBe("all");
    // icons: image emits a broken local icon image — rejected, default kept.
    expect(merged.icons).toBe("font");
    // Non-whitelisted keys never reach the converter.
    expect(merged).not.toHaveProperty("include-dir");
    expect(merged["note-caption"]).toBe("Note");
  });

  it("leaves the default attribute set unchanged when no header attributes are merged (zero regression)", () => {
    const base = buildAdocAttributes("en");
    expect(base).not.toHaveProperty("toc");
    expect(base).not.toHaveProperty("sectnums");
    expect(base).not.toHaveProperty("stem");
    expect(base.icons).toBe("font");
    expect(base.showtitle).toBe("true");
    expect(buildAdocAttributes("en", {})).toEqual(base);
  });

  it("persists the respectHeaderAttributes setting under the issue key, default OFF", () => {
    expect(RESPECT_HEADER_ATTRIBUTES_KEY).toBe("adkm.asciidoctor.respectHeaderAttributes");
    expect(respectHeaderAttributes.get()).toBe(false);
    setRespectHeaderAttributes(true);
    expect(localStorage.getItem("adkm.asciidoctor.respectHeaderAttributes")).toBe("true");
    setRespectHeaderAttributes(false);
    expect(localStorage.getItem("adkm.asciidoctor.respectHeaderAttributes")).toBe("false");
  });
});

describe("issue #477 — AsciiDoc diagram / math placeholders", () => {
  it("turns [source,mermaid] into a .geode-mermaid placeholder carrying the diagram source", async () => {
    const source = [
      "= Diagram",
      "",
      "[source,mermaid]",
      "----",
      "graph TD",
      "  A --> B",
      "----",
    ].join("\n");
    const { html } = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    const placeholder = parse(html).querySelector(".geode-mermaid[data-mermaid]");
    expect(placeholder).not.toBeNull();
    expect(placeholder!.getAttribute("data-mermaid")).toBe("graph TD\n  A --> B");
    expect(placeholder!.querySelector("pre.geode-mermaid-source code")?.textContent).toContain(
      "A --> B",
    );
    // The original highlighted listing must not remain as a plain code block.
    expect(parse(html).querySelector("code.language-mermaid")).toBeNull();
  });

  it("renders [stem] (latexmath) as a .geode-math block and inline stem as .geode-math-inline", async () => {
    const source = [
      "= Math",
      ":stem: latexmath",
      "",
      "[stem]",
      "++++",
      "\\sqrt{4} = 2",
      "++++",
      "",
      "Inline stem:[x^2] here.",
    ].join("\n");
    const { html } = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    const body = parse(html);
    const block = body.querySelector(".geode-math.geode-math-block[data-math]");
    expect(block).not.toBeNull();
    expect(block!.getAttribute("data-math")).toBe("\\sqrt{4} = 2");
    expect(block!.textContent).toBe("\\sqrt{4} = 2");
    const inline = body.querySelector(".geode-math.geode-math-inline[data-math]");
    expect(inline).not.toBeNull();
    expect(inline!.getAttribute("data-math")).toBe("x^2");
    expect(body.querySelector("div.stemblock")).toBeNull();
  });

  it("leaves asciimath (default :stem:) as inert text instead of feeding non-LaTeX to KaTeX", async () => {
    const source = ["= Math", "", "[stem]", "++++", "sqrt(4) = 2", "++++"].join("\n");
    const { html } = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    const body = parse(html);
    expect(body.querySelector(".geode-math[data-math]")).toBeNull();
    expect(body.textContent).toContain("sqrt(4) = 2");
  });

  it("turns [plantuml,svg] into a local .geode-plantuml placeholder with no automatic network render", async () => {
    const source = [
      "= Plant",
      "",
      "[plantuml,svg]",
      "----",
      "@startuml",
      "A -> B",
      "@enduml",
      "----",
    ].join("\n");
    const { html } = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    const body = parse(html);
    const block = body.querySelector(".geode-plantuml[data-plantuml]");
    expect(block).not.toBeNull();
    expect(block!.getAttribute("data-plantuml")).toBe("@startuml\nA -> B\n@enduml");
    expect(block!.querySelector("pre.geode-plantuml-source code")?.textContent).toContain("A -> B");
    // Sanitized core output never carries an interactive render button; the
    // preview hydration pass adds it, export leaves the source fallback.
    expect(html).not.toContain("<button");
  });

  it("also handles [source,plantuml] listings", async () => {
    const source = [
      "= Plant",
      "",
      "[source,plantuml]",
      "----",
      "@startuml",
      "A -> B",
      "@enduml",
      "----",
    ].join("\n");
    const { html } = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    const block = parse(html).querySelector(".geode-plantuml[data-plantuml]");
    expect(block).not.toBeNull();
    expect(block!.getAttribute("data-plantuml")).toContain("@startuml");
  });

  it("annotates [plantuml] block styles with a marker role but never inside verbatim blocks", () => {
    expect(PLANTUML_ROLE).toBe("geode-plantuml");
    const annotated = annotatePlantUmlBlocks(
      ["[plantuml,svg]", "----", "@startuml", "A -> B", "@enduml", "----"].join("\n"),
    );
    expect(annotated.split("\n")[0]).toBe('[plantuml,svg,role="geode-plantuml"]');

    const sample = ["[plantuml]", "----", "@startuml", "A -> B", "@enduml", "----"].join("\n");
    expect(annotatePlantUmlBlocks(sample).split("\n")[0]).toBe(
      '[plantuml,role="geode-plantuml"]',
    );

    // A literal sample inside a listing block must stay byte-identical.
    const literal = ["----", "[plantuml,svg]", "----"].join("\n");
    expect(annotatePlantUmlBlocks(literal)).toBe(literal);
  });

  it("exposes a pure DOM transform that can be applied outside the preview pipeline", () => {
    const html = transformAdocRenderBlocks(
      '<div class="stemblock"><div class="content">\\[x^2\\]</div></div>',
    );
    const el = parse(html).querySelector(".geode-math.geode-math-block");
    expect(el?.getAttribute("data-math")).toBe("x^2");
  });
});

describe("issue #477 — header attributes gating + cache key", () => {
  it("includes header attributes in the preview cache key so toggling them cannot reuse a stale fragment", async () => {
    const source = ["= Note", ":toc:", ":sectnums:", "", "== One", "", "Body."].join("\n");
    const off = await renderAsciiDocPreview(source, { forceInPage: true });
    expect(off.html).toContain("Note");
    expect(getPreviewCacheStats().size).toBe(1);

    const on = await renderAsciiDocPreview(source, { forceInPage: true, respectHeaderAttributes: true });
    expect(on.elapsedMs).toBeGreaterThan(0);
    expect(on.html).toContain('id="toc"');
    expect(on.html).toContain("1. One");
    expect(getPreviewCacheStats().size).toBe(2);

    const onAgain = await renderAsciiDocPreview(source, {
      forceInPage: true,
      respectHeaderAttributes: true,
    });
    expect(onAgain.elapsedMs).toBe(0);
  });

  it("keeps the header attribute toggle off by default (no header merge unless enabled)", async () => {
    const source = ["= Note", ":toc:", "", "== One"].join("\n");
    // Default call and explicit-off call share the same cache entry.
    await renderAsciiDocPreview(source, { forceInPage: true });
    const again = await renderAsciiDocPreview(source, {
      forceInPage: true,
      respectHeaderAttributes: false,
    });
    expect(again.elapsedMs).toBe(0);
    expect(getPreviewCacheStats().size).toBe(1);
  });

  it("export path renders the same placeholders without cache side effects", async () => {
    const source = [
      "= Export",
      ":stem: latexmath",
      "",
      "[source,mermaid]",
      "----",
      "graph TD",
      "A --> B",
      "----",
      "",
      "[stem]",
      "++++",
      "E = mc^2",
      "++++",
    ].join("\n");
    const html = await renderAsciiDocForExport(source, { forceInPage: true });
    const body = parse(html);
    expect(body.querySelector(".geode-mermaid[data-mermaid]")).not.toBeNull();
    const math = body.querySelector(".geode-math.geode-math-block[data-math]");
    expect(math?.getAttribute("data-math")).toBe("E = mc^2");
    expect(getPreviewCacheStats().size).toBe(0);
  });
});

describe("issue #477 — PlantUML explicit render button", () => {
  function plantUmlHost(): HTMLElement {
    const host = document.createElement("div");
    host.innerHTML =
      '<div class="geode-plantuml" data-plantuml="@startuml\nA -> B\n@enduml"><pre class="geode-plantuml-source"><code>@startuml\nA -&gt; B\n@enduml</code></pre></div>';
    return host;
  }

  it("does not render until clicked, then inserts sanitized SVG output", async () => {
    const host = plantUmlHost();
    const render = vi.fn(
      async () =>
        '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><script>alert(1)</script></svg>',
    );
    hydratePlantUml(host, { render, translate: (key) => key });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="plantuml-render-button"]');
    expect(btn).not.toBeNull();
    expect(render).not.toHaveBeenCalled();

    btn!.click();
    await vi.waitFor(() => expect(host.querySelector(".geode-plantuml-output svg")).not.toBeNull());
    expect(render).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith("@startuml\nA -> B\n@enduml");
    expect(host.querySelector(".geode-plantuml-output script")).toBeNull();
    expect(host.querySelector(".geode-plantuml-status")?.classList.contains("is-error")).toBe(false);
  });

  it("degrades with an inline error and keeps the source fallback when rendering fails", async () => {
    const host = plantUmlHost();
    const render = vi.fn(async () => {
      throw new Error("network blocked");
    });
    hydratePlantUml(host, {
      render,
      translate: (key, params) =>
        params?.error === undefined ? String(key) : `${String(key)}: ${String(params.error)}`,
    });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="plantuml-render-button"]')!;
    btn.click();
    await vi.waitFor(() =>
      expect(host.querySelector(".geode-plantuml-status")?.textContent).toContain("network blocked"),
    );
    expect(host.querySelector(".geode-plantuml-status")?.classList.contains("is-error")).toBe(true);
    expect(host.querySelector(".geode-plantuml-output")).toBeNull();
    expect(host.querySelector(".geode-plantuml-source code")?.textContent).toContain("@startuml");
    expect(btn.disabled).toBe(false);
  });

  it("is idempotent when the hydration pass runs twice on the same DOM", () => {
    const host = plantUmlHost();
    hydratePlantUml(host, { render: async () => "<svg></svg>" });
    hydratePlantUml(host, { render: async () => "<svg></svg>" });
    expect(host.querySelectorAll('[data-testid="plantuml-render-button"]')).toHaveLength(1);
  });
});

describe("issue #477 — include warnings reach the warning bar", () => {
  it("returns include warnings on the preview result and the warning bar renders them", async () => {
    const result = await renderAsciiDocPreview("Body\n\ninclude::ghost.adoc[]", {
      path: "root.adoc",
      files: ["root.adoc"],
      read: async () => {
        throw new Error("unexpected read");
      },
      forceInPage: true,
      skipCache: true,
    });
    expect(result.warnings.length).toBeGreaterThan(0);

    const markup = renderToStaticMarkup(
      createElement(IncludeWarningBar, { warnings: result.warnings }),
    );
    expect(markup).toContain('data-testid="include-warning-bar"');
    expect(markup).toContain('data-testid="include-warning-toggle"');
    expect(renderToStaticMarkup(createElement(IncludeWarningBar, { warnings: [] }))).toBe("");
  });
});
