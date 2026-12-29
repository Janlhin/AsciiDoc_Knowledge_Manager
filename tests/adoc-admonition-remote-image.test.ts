// @vitest-environment jsdom
/**
 * Issue #300 regression suite.
 *
 * `@asciidoctor/core@4.3.0` emits `<div class="title">` text labels ONLY when
 * the `icons` attribute is ABSENT (`src/converter/html5.js:605-635`);
 * `icons: "font"` needs Font Awesome (not shipped), and `icons: "text"` emits
 * a broken `<img src="./images/icons/*.text">`. We verify the real user sample
 * renders visible localized labels and that CSP-blocked remote images degrade
 * to a readable placeholder instead of a browser broken-image glyph.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  renderAsciiDocForExport,
  renderAsciiDocPreview,
  sanitizeAsciiDocHtml,
} from "@core/asciidoctorPreview";
import { localePref, setLocale } from "@core/i18n";

const ORIGINAL_PREF = localePref.get();
afterEach(() => setLocale(ORIGINAL_PREF));

const REAL_SAMPLE = [
  "[IMPORTANT]\n====\n🔒 **本库为私人文档库**\n====",
  "[NOTE]\n====\ntext\n====",
  "image:https://img.shields.io/badge/%E5%B9%B4%E5%BA%A6-2026-blueviolet[年度]",
  "[quote, 总纲]\n____\n克己复礼 · 修身养性\n____",
].join("\n\n");

function dom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("issue #300 — admonition labels and icons", () => {
  it("emits visible text labels (no Font Awesome glyphs or missing icon images)", async () => {
    setLocale("zh");
    const { html } = await renderAsciiDocPreview(REAL_SAMPLE, {
      forceInPage: true,
      skipCache: true,
    });
    const host = dom(html);
    expect(html).not.toContain('class="fa icon-');
    expect(html).not.toContain("./images/icons/");

    const important = host.querySelector(".admonitionblock.important td.icon .title");
    const note = host.querySelector(".admonitionblock.note td.icon .title");
    expect(important?.textContent).toBe("重要");
    expect(note?.textContent).toBe("备注");
    expect(host.querySelector(".admonitionblock.important td.content")?.textContent).toContain(
      "本库为私人文档库",
    );
    // The unrelated quote block still renders via Asciidoctor.
    expect(host.querySelector(".quoteblock .attribution")?.textContent).toContain("总纲");
  });

  it("localizes all five admonition captions in English, Simplified and Traditional Chinese", async () => {
    const source = ["IMPORTANT", "NOTE", "WARNING", "CAUTION", "TIP"]
      .map((name) => `[${name}]\n====\nbody\n====`)
      .join("\n\n");

    setLocale("en");
    const en = dom(
      (await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true })).html,
    );
    expect(
      Array.from(en.querySelectorAll(".admonitionblock td.icon .title")).map((n) => n.textContent),
    ).toEqual(["Important", "Note", "Warning", "Caution", "Tip"]);

    setLocale("zh");
    const zh = dom(
      (await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true })).html,
    );
    expect(
      Array.from(zh.querySelectorAll(".admonitionblock td.icon .title")).map((n) => n.textContent),
    ).toEqual(["重要", "备注", "警告", "注意", "提示"]);

    setLocale("zh");
    const zhHant = dom(
      (
        await renderAsciiDocPreview(source, {
          forceInPage: true,
          skipCache: true,
          captionLocale: "zh-Hant",
        })
      ).html,
    );
    expect(
      Array.from(zhHant.querySelectorAll(".admonitionblock td.icon .title")).map(
        (n) => n.textContent,
      ),
    ).toEqual(["重要", "備註", "警告", "注意", "提示"]);
  });

  it("re-renders on locale change even when the preview cache is enabled", async () => {
    const source = "[NOTE]\n====\ntext\n====";
    setLocale("en");
    const en = await renderAsciiDocPreview(source, { forceInPage: true });
    expect(en.html).toContain('<div class="title">Note</div>');
    setLocale("zh");
    const zh = await renderAsciiDocPreview(source, { forceInPage: true });
    expect(zh.html).toContain('<div class="title">备注</div>');
  });

  it("produces the same labels through the worker path (or its in-page fallback)", async () => {
    setLocale("zh");
    const { html } = await renderAsciiDocPreview(REAL_SAMPLE, { skipCache: true });
    expect(html).toContain('<div class="title">重要</div>');
    expect(html).toContain('<div class="title">备注</div>');
  });
});

describe("issue #300 — CSP-blocked remote images", () => {
  it("degrades a shields.io badge into a readable placeholder, not a broken <img>", async () => {
    setLocale("zh");
    const { html } = await renderAsciiDocPreview(REAL_SAMPLE, {
      forceInPage: true,
      skipCache: true,
    });
    const host = dom(html);
    expect(host.querySelector('img[src^="https://"]')).toBeNull();
    const placeholder = host.querySelector<HTMLElement>(
      '[data-testid="adoc-remote-image-placeholder"]',
    );
    expect(placeholder).not.toBeNull();
    expect(placeholder!.tagName).toBe("SPAN");
    expect(placeholder!.getAttribute("data-remote-src")).toBe(
      "https://img.shields.io/badge/%E5%B9%B4%E5%BA%A6-2026-blueviolet",
    );
    expect(placeholder!.querySelector(".adoc-remote-image-alt")?.textContent).toBe("年度");
    expect(placeholder!.querySelector(".adoc-remote-image-note")?.textContent).toBe(
      "外链图片未加载",
    );
  });

  it("keeps vault-local images and data: images untouched", async () => {
    setLocale("zh");
    const source = [
      "image::images/logo.png[Logo]",
      "",
      'pass:[<img src="data:image/png;base64,AAAA" alt="inline">]',
    ].join("\n");
    const { html } = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
    });
    const host = dom(html);
    expect(host.querySelector('img[src="images/logo.png"]')?.getAttribute("alt")).toBe("Logo");
    expect(host.querySelector('img[src="data:image/png;base64,AAAA"]')?.getAttribute("alt")).toBe(
      "inline",
    );
    expect(host.querySelectorAll('[data-testid="adoc-remote-image-placeholder"]')).toHaveLength(0);
  });

  it("degrades http: and protocol-relative images too", () => {
    setLocale("en");
    const clean = sanitizeAsciiDocHtml(
      '<img src="http://example.com/a.png" alt="A"><img src="//example.com/b.png" alt="B">',
    );
    const host = dom(clean);
    expect(host.querySelectorAll("img")).toHaveLength(0);
    const placeholders = Array.from(
      host.querySelectorAll('[data-testid="adoc-remote-image-placeholder"]'),
    );
    expect(placeholders.map((p) => p.querySelector(".adoc-remote-image-alt")?.textContent)).toEqual([
      "A",
      "B",
    ]);
    expect(placeholders[0]?.querySelector(".adoc-remote-image-note")?.textContent).toBe(
      "External image not loaded",
    );
  });

  it("keeps remote images on the export path (standalone HTML has no app CSP)", async () => {
    setLocale("zh");
    const source = "[IMPORTANT]\n====\nnotice\n====\n\nimage:https://example.com/badge.svg[Badge]";
    const html = await renderAsciiDocForExport(source, { forceInPage: true });
    const host = dom(html);
    expect(host.querySelector('img[src="https://example.com/badge.svg"]')?.getAttribute("alt")).toBe(
      "Badge",
    );
    expect(host.querySelectorAll('[data-testid="adoc-remote-image-placeholder"]')).toHaveLength(0);
    expect(host.querySelector(".admonitionblock.important td.icon .title")?.textContent).toBe(
      "重要",
    );
  });
});
