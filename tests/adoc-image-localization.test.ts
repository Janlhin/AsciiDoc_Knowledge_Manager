// @vitest-environment jsdom
/**
 * A6: AsciiDoc image path localization.
 *
 * Pins the relative-target rules:
 *  - an image written in an included partial resolves against THAT partial's
 *    directory (one level / two levels deep), not the root document;
 *  - the root document's own relative images do not regress;
 *  - root-relative, escape-root, external, data: and anchor targets are
 *    handled conservatively;
 *  * after render, local <img src> values are mapped to attachments through
 *    the injected resolver + imageSrc provider; unresolved ones degrade.
 */
import { describe, expect, it, vi } from "vitest";
import {
  localizeAdocImages,
  normalizeVaultImageTarget,
  rewriteAdocImageSources,
} from "@core/adocImages";

describe("A6 normalizeVaultImageTarget", () => {
  it("keeps a root document's own relative image at the vault root", () => {
    expect(normalizeVaultImageTarget("images/logo.png", "root.adoc")).toBe("images/logo.png");
    expect(normalizeVaultImageTarget("logo.png", "root.adoc")).toBe("logo.png");
  });

  it("resolves a partial's relative image against the partial's folder", () => {
    expect(normalizeVaultImageTarget("logo.png", "partials/intro.adoc")).toBe(
      "partials/logo.png",
    );
    expect(normalizeVaultImageTarget("images/fig.png", "docs/chapters/one.adoc")).toBe(
      "docs/chapters/images/fig.png",
    );
  });

  it("walks .. up from a partial without escaping the vault root", () => {
    expect(normalizeVaultImageTarget("../assets/x.png", "partials/intro.adoc")).toBe(
      "assets/x.png",
    );
    expect(
      normalizeVaultImageTarget("../../assets/y.png", "partials/deep/intro.adoc"),
    ).toBe("assets/y.png");
  });

  it("treats a leading / as vault-root-relative", () => {
    expect(normalizeVaultImageTarget("/assets/x.png", "partials/intro.adoc")).toBe(
      "assets/x.png",
    );
  });

  it("returns null for escape-root, external, data:, anchor and placeholder targets", () => {
    expect(normalizeVaultImageTarget("../../etc/passwd", "partials/intro.adoc")).toBeNull();
    expect(normalizeVaultImageTarget("https://example.com/x.png", "root.adoc")).toBeNull();
    expect(normalizeVaultImageTarget("data:image/png;base64,AAAA", "root.adoc")).toBeNull();
    expect(normalizeVaultImageTarget("#section", "root.adoc")).toBeNull();
    expect(normalizeVaultImageTarget("{imagesdir}/logo.png", "root.adoc")).toBeNull();
  });
});

describe("A6 rewriteAdocImageSources", () => {
  it("rewrites a block image macro inside a partial against its folder", () => {
    const source = "= Intro\n\nimage::logo.png[Scoped logo]\n";
    const out = rewriteAdocImageSources(source, "partials/intro.adoc");
    expect(out).toContain("image::partials/logo.png[Scoped logo]");
  });

  it("rewrites an inline image macro and a raw <img src> in the partial", () => {
    const source = "See image:logo.png[] and <img src=\"../assets/x.png\"> here.\n";
    const out = rewriteAdocImageSources(source, "partials/intro.adoc");
    expect(out).toContain("image:partials/logo.png[]");
    expect(out).toContain('<img src="assets/x.png">');
  });

  it("does not regress the root document's relative images", () => {
    const source = "image::images/logo.png[Root logo]\n";
    const out = rewriteAdocImageSources(source, "root.adoc");
    expect(out).toContain("image::images/logo.png[Root logo]");
  });

  it("leaves external URLs and attribute placeholders untouched", () => {
    const source = [
      'image::https://example.com/x.png[Ext]',
      'image:{imagesdir}/logo.png[Attr]',
      '<img src="https://example.com/y.png">',
    ].join("\n");
    const out = rewriteAdocImageSources(source, "partials/intro.adoc");
    expect(out).toContain("image::https://example.com/x.png[Ext]");
    expect(out).toContain("image:{imagesdir}/logo.png[Attr]");
    expect(out).toContain('<img src="https://example.com/y.png">');
  });
});

describe("A6 localizeAdocImages (post-render DOM)", () => {
  function makeCtx(overrides: {
    resolve?: (target: string, fromPath: string) => string | null;
    imageSrc?: (path: string) => Promise<string>;
  }) {
    const resolve = vi.fn(overrides.resolve ?? ((target: string) => target));
    const imageSrc = vi.fn(overrides.imageSrc ?? (async () => "blob:fake-url"));
    return { resolve, imageSrc };
  }

  it("swaps a local img src to the readable attachment URL", async () => {
    const root = document.createElement("div");
    root.innerHTML = '<img src="images/logo.png" alt="logo">';
    const { resolve, imageSrc } = makeCtx({});

    await localizeAdocImages(root, {
      resolveAttachment: resolve,
      imageSrc,
      fromPath: "root.adoc",
    });

    expect(resolve).toHaveBeenCalledWith("images/logo.png", "root.adoc");
    expect(imageSrc).toHaveBeenCalledWith("images/logo.png");
    const img = root.querySelector("img");
    expect(img?.src).toBe("blob:fake-url");
    expect(img?.classList.contains("geode-embed-failed")).toBe(false);
    expect(img?.getAttribute("data-failed")).toBeNull();
  });

  it("marks the image failed when the attachment cannot be resolved", async () => {
    const root = document.createElement("div");
    root.innerHTML = '<img src="missing.png" alt="债务图">';
    const { imageSrc } = makeCtx({ resolve: () => null });

    await localizeAdocImages(root, {
      resolveAttachment: () => null,
      imageSrc,
      fromPath: "root.adoc",
    });

    const img = root.querySelector("img");
    expect(img?.classList.contains("geode-embed-failed")).toBe(true);
    expect(img?.getAttribute("data-failed")).toBe("");
    expect(img?.getAttribute("src")?.startsWith("data:image/svg+xml")).toBe(true);
    expect(img?.getAttribute("alt")).toBe("债务图");
    expect(imageSrc).not.toHaveBeenCalled();
  });

  it("skips external, data: and anchor srcs without resolving them", async () => {
    const root = document.createElement("div");
    root.innerHTML = [
      '<img src="https://example.com/x.png">',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="#section">',
    ].join("");
    const { resolve, imageSrc } = makeCtx({});

    await localizeAdocImages(root, {
      resolveAttachment: resolve,
      imageSrc,
      fromPath: "root.adoc",
    });

    expect(resolve).not.toHaveBeenCalled();
    expect(imageSrc).not.toHaveBeenCalled();
  });
});
