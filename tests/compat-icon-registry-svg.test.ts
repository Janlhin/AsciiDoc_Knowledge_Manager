// @vitest-environment jsdom
/**
 * Issue #408 follow-up: compat `addIcon()`-registered icons reach the host DOM
 * through `setIcon`, `addRibbonIcon` and `getIcon`/`getIconSvg`. The core
 * allowlist rebuild (`@core/iconSvg`) runs at the registry source, so every
 * injection point only receives whitelist-rebuilt SVG markup (or null ->
 * fallback placeholder/letter).
 */
import { describe, expect, it } from "vitest";
import {
  addIcon,
  getIcon,
  getIconIds,
  getIconSvg,
  setIcon,
} from "@compat/obsidian/icons";
import { Plugin, type App, type PluginManifest } from "@compat/obsidian/plugin";

const ALLOWED_TAGS = new Set(["svg", "path", "rect", "circle", "line", "polyline", "g"]);
const DANGEROUS =
  /onload|onerror|onclick|onmouseover|foreignobject|javascript:|href=|<script|<image|<style|style=/i;

const MALICIOUS_INNER =
  '<image href="https://evil.test/x.svg" xlink:href="javascript:alert(4)" onerror="alert(5)"/>' +
  '<foreignObject><img src="x" onerror="alert(6)"/></foreignObject>' +
  '<script>alert(8)</script>' +
  '<path d="M2 2h20" onclick="alert(2)" style="fill:red"/>';

const SAFE_INNER = '<path d="M12 2.5v3M12 18.5v3"/><circle cx="12" cy="12" r="3.5"/>';

function assertCleanSvg(host: HTMLElement): void {
  expect(host.innerHTML).not.toMatch(DANGEROUS);
  const elements = Array.from(host.querySelectorAll("svg, svg *"));
  expect(elements.length).toBeGreaterThan(0);
  for (const el of elements) {
    expect(ALLOWED_TAGS.has(el.localName.toLowerCase())).toBe(true);
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      expect(name).not.toMatch(/^on/);
      expect(name).not.toBe("style");
      expect(name).not.toBe("href");
      expect(name).not.toBe("xlink:href");
    }
  }
}

describe("compat icon registry sanitization (#408)", () => {
  it("getIconSvg strips on*/href/image/foreignObject/script from addIcon markup", () => {
    addIcon("evil-xss", MALICIOUS_INNER);
    const svg = getIconSvg("evil-xss");
    expect(svg).not.toBeNull();
    expect(svg).not.toMatch(DANGEROUS);
    const host = document.createElement("div");
    host.innerHTML = svg ?? "";
    assertCleanSvg(host);
    expect(host.querySelector("path")?.getAttribute("d")).toBe("M2 2h20");
  });

  it("setIcon injects only sanitized markup; unknown icons fall back to the missing placeholder", () => {
    addIcon("evil-xss", MALICIOUS_INNER);
    const parent = document.createElement("div");
    setIcon(parent, "evil-xss");
    assertCleanSvg(parent);
    expect(parent.querySelector("svg")).not.toBeNull();

    const unknown = document.createElement("div");
    setIcon(unknown, "no-such-icon-zzz");
    expect(unknown.querySelector("svg")).toBeNull();
    expect(unknown.querySelector(".geode-icon-missing")).not.toBeNull();
  });

  it("keeps the built-in star icon renderable through getIconSvg and setIcon", () => {
    const svg = getIconSvg("star");
    expect(svg).not.toBeNull();
    expect(svg).not.toMatch(DANGEROUS);
    expect(svg).toContain("<svg");

    const parent = document.createElement("div");
    setIcon(parent, "star");
    const path = parent.querySelector("path");
    expect(path).not.toBeNull();
    expect(path?.getAttribute("d")).toContain("12 2.5");
  });

  it("addRibbonIcon injects sanitized icon markup (no on*/image/foreignObject/script/href/style)", () => {
    addIcon("evil-xss", MALICIOUS_INNER);
    let captured: HTMLElement | null = null;
    const app = {
      _geode: {
        plugins: {
          addRibbonElement: (_id: string, el: HTMLElement): (() => void) => {
            captured = el;
            return () => undefined;
          },
        },
      },
    } as unknown as App;
    const manifest: PluginManifest = {
      id: "compat-icon-test",
      name: "Compat Icon Test",
      author: "",
      version: "1.0.0",
      minAppVersion: "",
      description: "",
    };
    class TestPlugin extends Plugin {}
    const plugin = new TestPlugin(app, manifest);
    const ribbon = plugin.addRibbonIcon("evil-xss", "Ribbon", () => undefined);
    expect(ribbon).toBe(captured);
    assertCleanSvg(ribbon);
  });

  it("getIcon returns a sanitized element for a safe registered icon", () => {
    addIcon("safe-xss", SAFE_INNER);
    const el = getIcon("safe-xss");
    expect(el).not.toBeNull();
    expect(el instanceof SVGSVGElement).toBe(true);
    expect(el?.outerHTML).not.toMatch(DANGEROUS);
    expect(getIconIds()).toContain("safe-xss");
  });
});
