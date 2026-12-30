// @vitest-environment jsdom
/**
 * Local rendering of static shields.io badge URLs in the reading view.
 *
 * Badge URLs are parsed offline and replaced by safe inline SVG, with no
 * network request and no CSP change. Unparseable badges and all other remote
 * images keep the generic placeholder.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  renderAsciiDocForExport,
  renderAsciiDocPreview,
  sanitizeAsciiDocHtml,
} from "@core/asciidoctorPreview";
import { parseShieldsBadgeUrl } from "@core/shieldsBadge";

const REAL_BADGES = [
  "image:https://img.shields.io/badge/%E5%80%BA%E5%8A%A1-%C2%A535,280.52-red[债务]",
  "image:https://img.shields.io/badge/%E4%BD%93%E9%87%8D-82kg-orange[体重]",
  "image:https://img.shields.io/badge/%E5%B9%B4%E5%BA%A6-2026_%E9%9D%A9%E5%91%BD%E5%B9%B4-blueviolet[年度]",
  "image:https://img.shields.io/badge/%E7%89%88%E6%9C%AC-8.3.0-brightgreen[版本]",
].join("\n");

function dom(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

function badgeTexts(host: HTMLElement): Array<[string | null, string | null]> {
  return Array.from(host.querySelectorAll('[data-testid="adoc-shields-badge"]')).map((svg) => [
    svg.querySelector('[data-testid="adoc-shields-badge-label"]')?.textContent ?? null,
    svg.querySelector('[data-testid="adoc-shields-badge-message"]')?.textContent ?? null,
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("static badge URL parsing", () => {
  it("decodes percent-encoded text and maps _ to a space", () => {
    expect(
      parseShieldsBadgeUrl(
        "https://img.shields.io/badge/%E5%B9%B4%E5%BA%A6-2026_%E9%9D%A9%E5%91%BD%E5%B9%B4-blueviolet",
      ),
    ).toEqual({ label: "年度", message: "2026 革命年", color: "#8a2be2" });
  });

  it("maps -- to a literal hyphen and keeps single - as separator", () => {
    expect(
      parseShieldsBadgeUrl("https://img.shields.io/badge/build--status-passing--now-green"),
    ).toEqual({ label: "build-status", message: "passing-now", color: "#97ca00" });
  });

  it("allows a message-only badge and percent-encoded #rgb / #rrggbb colours", () => {
    expect(parseShieldsBadgeUrl("https://img.shields.io/badge/passing-%234c1")).toEqual({
      label: "",
      message: "passing",
      color: "#4c1",
    });
    expect(parseShieldsBadgeUrl("https://img.shields.io/badge/ok-ready-%231234AB")).toEqual({
      label: "ok",
      message: "ready",
      color: "#1234ab",
    });
  });

  it("accepts the controlled named palette", () => {
    for (const name of [
      "red", "orange", "blueviolet", "brightgreen", "green", "blue", "yellow", "lightgrey",
    ]) {
      expect(parseShieldsBadgeUrl(`https://img.shields.io/badge/a-b-${name}`)).not.toBeNull();
    }
  });

  it("rejects unknown colours, injection payloads, extra fields and non-badge URLs", () => {
    const bad = [
      "https://img.shields.io/badge/a-b-notacolor",
      "https://img.shields.io/badge/a-b-red%22%20onload%3Dalert(1)",
      "https://img.shields.io/badge/a-b-c-d-red",
      "https://img.shields.io/badge/a-b-red?style=flat",
      "https://img.shields.io/badge/a-b-red#frag",
      "http://img.shields.io/badge/a-b-red",
      "https://evil.example/badge/a-b-red",
      "https://img.shields.io/badge/a-b-red%0Aonload%3D1",
      "https://img.shields.io/badge/%ZZ-b-red",
    ];
    for (const url of bad) expect(parseShieldsBadgeUrl(url)).toBeNull();
  });

  it("rejects inherited object keys as colours", () => {
    const inherited = [
      "constructor",
      "CONSTRUCTOR",
      "%63onstructor",
      "__proto__",
      "%5F%5Fproto%5F%5F",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "__defineGetter__",
    ];
    for (const name of inherited) {
      expect(parseShieldsBadgeUrl(`https://img.shields.io/badge/a-b-${name}`)).toBeNull();
    }
  });
});

describe("reading-view badge rendering", () => {
  it("renders the four real badge examples locally as two-part SVG", async () => {
    const { html } = await renderAsciiDocPreview(REAL_BADGES, {
      forceInPage: true,
      skipCache: true,
    });
    const host = dom(html);
    expect(host.querySelectorAll('img[src^="https://"]')).toHaveLength(0);
    expect(badgeTexts(host)).toEqual([
      ["债务", "¥35,280.52"],
      ["体重", "82kg"],
      ["年度", "2026 革命年"],
      ["版本", "8.3.0"],
    ]);
    const colors = Array.from(host.querySelectorAll('[data-testid="adoc-shields-badge"]')).map(
      (svg) => {
        const paths = svg.querySelectorAll("path");
        return paths[paths.length - 2]?.getAttribute("fill");
      },
    );
    expect(colors).toEqual(["#e05d44", "#fe7d37", "#8a2be2", "#4c1"]);
  });

  it("makes no network request and emits no external URL or executable attribute", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("network is forbidden");
    });
    const openSpy = vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => {
      throw new Error("network is forbidden");
    });
    const { html } = await renderAsciiDocPreview(REAL_BADGES, {
      forceInPage: true,
      skipCache: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(html).not.toContain("img.shields.io");
    expect(html).not.toContain("https://");
    const svg = dom(html).querySelector('[data-testid="adoc-shields-badge"]')!;
    expect(svg.tagName.toLowerCase()).toBe("svg");
    for (const el of [svg, ...Array.from(svg.querySelectorAll("*"))]) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase().startsWith("on")).toBe(false);
      }
    }
    expect(svg.querySelector("script, foreignObject, image, style, a")).toBeNull();
  });

  it("renders safe local SVG even in restricted mode", () => {
    const clean = sanitizeAsciiDocHtml(
      '<img src="https://img.shields.io/badge/build-passing-brightgreen" alt="build">',
      { restrict: true },
    );
    expect(badgeTexts(dom(clean))).toEqual([["build", "passing"]]);
  });

  it("degrades invalid colour and injection-shaped badge URLs to the generic placeholder", () => {
    const urls = [
      "https://img.shields.io/badge/a-b-notacolor",
      'https://img.shields.io/badge/a-b-red" onload="alert(1)',
      "https://img.shields.io/badge/a-b-red%22%20onload%3Dalert(1)",
    ];
    for (const url of urls) {
      const clean = sanitizeAsciiDocHtml(`<img src="${url.replace(/"/g, "&quot;")}" alt="bad">`);
      const host = dom(clean);
      expect(host.querySelector('[data-testid="adoc-shields-badge"]')).toBeNull();
      const placeholder = host.querySelector('[data-testid="adoc-remote-image-placeholder"]');
      expect(placeholder).not.toBeNull();
      expect(placeholder!.querySelector(".adoc-remote-image-alt")?.textContent).toBe("bad");
      expect(clean).not.toMatch(/\son\w+\s*=/i);
    }
  });

  it("degrades inherited-key colours to the generic placeholder without writing a fill", () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      const clean = sanitizeAsciiDocHtml(
        `<img src="https://img.shields.io/badge/a-b-${name}" alt="bad">`,
      );
      const host = dom(clean);
      expect(host.querySelector('[data-testid="adoc-shields-badge"]')).toBeNull();
      expect(host.querySelectorAll("[fill]")).toHaveLength(0);
      const placeholder = host.querySelector('[data-testid="adoc-remote-image-placeholder"]');
      expect(placeholder).not.toBeNull();
      expect(placeholder!.querySelector(".adoc-remote-image-alt")?.textContent).toBe("bad");
      expect(clean).not.toContain("native code");
    }
  });

  it("keeps generic remote image degradation and local / data: images unchanged", async () => {
    const source = [
      "image::images/logo.png[Logo]",
      "",
      'pass:[<img src="data:image/png;base64,AAAA" alt="inline">]',
      "",
      "image:https://example.com/photo.png[Photo]",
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
    expect(host.querySelector('img[src^="https://"]')).toBeNull();
    const placeholder = host.querySelector('[data-testid="adoc-remote-image-placeholder"]');
    expect(placeholder?.getAttribute("data-remote-src")).toBe("https://example.com/photo.png");
    expect(placeholder?.querySelector(".adoc-remote-image-alt")?.textContent).toBe("Photo");
  });
});

describe("export path", () => {
  it("keeps external badge URLs and injects no inline SVG", async () => {
    const html = await renderAsciiDocForExport(REAL_BADGES, { forceInPage: true });
    const host = dom(html);
    expect(host.querySelectorAll('[data-testid="adoc-shields-badge"]')).toHaveLength(0);
    expect(host.querySelectorAll('img[src^="https://img.shields.io/badge/"]')).toHaveLength(4);
  });
});
