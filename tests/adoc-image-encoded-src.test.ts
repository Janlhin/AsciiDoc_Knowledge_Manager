// @vitest-environment jsdom
/**
 * #142: a valid attachment whose name contains a space must not fall into the
 * failed-image branch. Asciidoctor percent-encodes the space in the emitted
 * `<img src>` (`my image.png` -> `my%20image.png`), while the vault index holds
 * the real name, so the encoded src has to be decoded before resolving.
 * Resolution order stays raw-first, so a file literally named `a%20b.png`
 * still wins over a decoded candidate.
 */
import { describe, expect, it, vi } from "vitest";
import { localizeAdocImages } from "@core/adocImages";
import { renderAsciiDocPreview } from "@core/asciidoctorPreview";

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

async function localize(html: string, files: string[], fromPath = "notes/report.adoc") {
  const root = document.createElement("div");
  root.innerHTML = html;
  const resolveAttachment = resolverFor(files);
  const imageSrc = vi.fn(async (p: string) => `blob:${p}`);
  await localizeAdocImages(root, { resolveAttachment, imageSrc, fromPath });
  return { root, resolveAttachment, imageSrc };
}

describe("#142 encoded image src (space in the attachment name)", () => {
  it("the converter really emits the space percent-encoded", async () => {
    const { html } = await renderAsciiDocPreview("image::notes/images/my image.png[空格图]", {
      forceInPage: true,
      skipCache: true,
    });
    expect(html).toContain('src="notes/images/my%20image.png"');
  });

  it("resolves a converter-encoded block image to the existing attachment", async () => {
    const { html } = await renderAsciiDocPreview("image::notes/images/my image.png[空格图]", {
      forceInPage: true,
      skipCache: true,
    });
    const { root, imageSrc } = await localize(html, ["notes/images/my image.png"]);
    const img = root.querySelector("img")!;
    expect(img.classList.contains("geode-embed-failed")).toBe(false);
    expect(imageSrc).toHaveBeenCalledWith("notes/images/my image.png");
    expect(img.getAttribute("src")).toBe("blob:notes/images/my image.png");
    expect(img.getAttribute("alt")).toBe("空格图");
  });

  it("resolves an inline image with an explicit %20 and a Chinese name", async () => {
    const { root } = await localize(
      '<img src="notes/images/%E5%80%BA%E5%8A%A1%20%E8%A1%A8.png" alt="债务 表">',
      ["notes/images/债务 表.png"],
    );
    const img = root.querySelector("img")!;
    expect(img.classList.contains("geode-embed-failed")).toBe(false);
    expect(img.getAttribute("src")).toBe("blob:notes/images/债务 表.png");
  });

  it("keeps raw-first order: a file literally named with %20 wins", async () => {
    const { root, resolveAttachment } = await localize('<img src="a%20b.png" alt="x">', [
      "a%20b.png",
      "a b.png",
    ]);
    expect(root.querySelector("img")!.getAttribute("src")).toBe("blob:a%20b.png");
    expect(resolveAttachment).toHaveBeenCalledTimes(1);
  });

  it("a malformed escape does not throw and still degrades when nothing resolves", async () => {
    const { root } = await localize('<img src="100%.png" alt="百分比">', []);
    const img = root.querySelector("img")!;
    expect(img.classList.contains("geode-embed-failed")).toBe(true);
    expect(img.getAttribute("alt")).toBe("百分比");
  });

  it("a genuinely missing image still degrades with its full alt text intact", async () => {
    const { root } = await localize('<img src="notes/images/missing%20one.png" alt="缺失的图片替代文本">', [
      "notes/images/other.png",
    ]);
    const img = root.querySelector("img")!;
    expect(img.classList.contains("geode-embed-failed")).toBe(true);
    expect(img.getAttribute("alt")).toBe("缺失的图片替代文本");
  });
});
