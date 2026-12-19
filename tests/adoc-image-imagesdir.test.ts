// @vitest-environment jsdom
/**
 * #147: `:imagesdir:` combined with the include rewrite must resolve against
 * the including file's own directory. A block image in `t142b/d2.adoc` with
 * `:imagesdir: images` must land at `t142b/images/ok.png` — not fuzz to a
 * same-named `t142/images/ok.png` in another folder.
 */
import { describe, expect, it, vi } from "vitest";
import {
  localizeAdocImages,
  resolveAdocImageTarget,
  rewriteAdocImageSources,
} from "@core/adocImages";

/** Resolver over a fixed vault file list: exact path, then basename (case-insensitive). */
function resolverFor(files: string[]) {
  return vi.fn((target: string): string | null => {
    const lower = target.toLowerCase();
    const exact = files.find((f) => f.toLowerCase() === lower);
    if (exact) return exact;
    const base = lower.split("/").pop();
    return files.find((f) => f.toLowerCase().split("/").pop() === base) ?? null;
  });
}

describe("#147 imagesdir joined relative to the including document", () => {
  it("resolves the target under the file's own imagesdir folder", () => {
    expect(resolveAdocImageTarget("ok.png", "images", "t142b/d2.adoc")).toBe(
      "t142b/images/ok.png",
    );
    // A sibling folder's same-named file must never be the candidate.
    expect(resolveAdocImageTarget("ok.png", "images", "t142b/d2.adoc")).not.toBe(
      "t142/images/ok.png",
    );
  });

  it("rewrites a block image macro with the imagesdir joined relative to the file", () => {
    const source = "= d2\n:imagesdir: images\n\nimage::ok.png[own image]\n";
    const out = rewriteAdocImageSources(source, "t142b/d2.adoc");
    expect(out).toContain("image::/t142b/images/ok.png[own image]");
    expect(out).not.toContain("t142/images/ok.png");
  });

  it("resolves the existing attachment in the file's own folder", async () => {
    const files = ["t142/images/ok.png", "t142b/images/ok.png"];
    const resolveAttachment = resolverFor(files);
    const imageSrc = vi.fn(async (p: string) => `blob:${p}`);
    const root = document.createElement("div");
    root.innerHTML = '<img src="/t142b/images/ok.png" alt="own image">';

    await localizeAdocImages(root, {
      resolveAttachment,
      imageSrc,
      fromPath: "t142b/d2.adoc",
    });

    expect(root.querySelector("img")!.getAttribute("src")).toBe("blob:t142b/images/ok.png");
    expect(root.querySelector("img")!.classList.contains("geode-embed-failed")).toBe(false);
  });

  it("does not fuzz to a same-named sibling when the resolved path misses", async () => {
    // t142b/images/ok.png is absent; only the other folder's ok.png remains.
    const files = ["t142/images/ok.png", "t142b/images/other.png"];
    const resolveAttachment = resolverFor(files);
    const imageSrc = vi.fn(async (p: string) => `blob:${p}`);
    const root = document.createElement("div");
    root.innerHTML = '<img src="images/t142b/ok.png" alt="own image">';

    await localizeAdocImages(root, {
      resolveAttachment,
      imageSrc,
      fromPath: "t142b/d2.adoc",
    });

    const img = root.querySelector("img")!;
    expect(img.classList.contains("geode-embed-failed")).toBe(true);
    expect(img.getAttribute("src")).not.toContain("t142/images/ok.png");
    expect(imageSrc).not.toHaveBeenCalled();
  });
});
