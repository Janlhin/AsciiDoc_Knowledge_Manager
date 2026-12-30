// @vitest-environment jsdom
/**
 * Issue #408: plugin-contributed `iconSvg` is injected into the shell via
 * dangerouslySetInnerHTML. Root-tag-only validation let `on*` handlers,
 * `href`/`xlink:href`, `<foreignObject>` and `style` through; every shell
 * entry point must rebuild a strict allowlisted SVG before injection.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { SidebarPanelContribution } from "@core/plugins";
import { sanitizeSvgIconMarkup } from "@core/iconSvg";
import { SidebarPanelIcon as RibbonIcon } from "../src/app/Ribbon";
import { SidebarPanelIcon as ShellChromeIcon } from "../src/app/components/ShellChrome";
import { SidebarPanelIcon as AppIcon } from "../src/app/App";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALLOWED_TAGS = new Set(["svg", "path", "rect", "circle", "line", "polyline", "g"]);

const ICON_COMPONENTS = [
  ["App", AppIcon],
  ["Ribbon", RibbonIcon],
  ["ShellChrome", ShellChromeIcon],
] as const;

const MALICIOUS_ICON =
  '<svg onload="alert(1)" style="position:fixed" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M2 2h20" onclick="alert(2)" style="fill:red"/>' +
  '<circle cx="5" cy="5" r="2" onmouseover="alert(3)"/>' +
  '<image href="https://evil.test/x.svg" xlink:href="javascript:alert(4)" onerror="alert(5)"/>' +
  '<foreignObject><img src="x" onerror="alert(6)"/></foreignObject>' +
  '<a href="javascript:alert(7)"><rect x="1" y="1" width="2" height="2"/></a>' +
  '<script>alert(8)</script>' +
  "</svg>";

const BUILTIN_LIKE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" class="svg-icon" viewBox="0 0 24 24" ' +
  'width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="3" y="3" width="18" height="18" rx="3"/>' +
  '<circle cx="8.5" cy="8.5" r="1.2" fill="currentColor" stroke="none"/>' +
  '<path d="M12 2.5v3M12 18.5v3"/>' +
  '<line x1="1" y1="2" x2="3" y2="4"/>' +
  '<polyline points="1,2 3,4 5,6"/>' +
  '<g opacity="0.5"><path d="M0 0h1"/></g>' +
  "</svg>";

function panel(iconSvg: string): SidebarPanelContribution {
  return { id: "p", side: "left", title: "Note", iconSvg, el: document.createElement("div") };
}

const roots: Root[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await act(async () => {
      roots.pop()?.unmount();
    });
  }
  document.body.innerHTML = "";
});

async function renderIcon(
  Component: (typeof ICON_COMPONENTS)[number][1],
  iconSvg: string,
): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<Component panel={panel(iconSvg)} />);
  });
  return host;
}

function assertNoDangerousMarkup(host: HTMLElement): void {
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
      expect(attr.value).not.toMatch(/url\s*\(/i);
    }
  }
  expect(host.innerHTML).not.toMatch(/onload|onerror|onclick|foreignobject|javascript:/i);
}

describe("sanitizeSvgIconMarkup — allowlist rebuild", () => {
  it("returns the sanitized markup string for a legitimate icon", () => {
    const clean = sanitizeSvgIconMarkup(BUILTIN_LIKE_ICON);
    expect(clean).not.toBeNull();
    expect(clean).toContain('viewBox="0 0 24 24"');
    expect(clean).toContain('d="M12 2.5v3M12 18.5v3"');
    expect(clean).not.toContain("class=");
    expect(clean).not.toMatch(/onload|style|href/i);
  });

  it("strips event handlers, href, style, foreignObject and script while keeping geometry", () => {
    const clean = sanitizeSvgIconMarkup(MALICIOUS_ICON);
    expect(clean).not.toBeNull();
    const host = document.createElement("div");
    host.innerHTML = clean ?? "";
    assertNoDangerousMarkup(host);
    expect(host.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(host.querySelector("path")?.getAttribute("d")).toBe("M2 2h20");
    expect(host.querySelector("circle")?.getAttribute("r")).toBe("2");
  });

  it("rejects non-svg roots, multiple roots and empty markup", () => {
    expect(sanitizeSvgIconMarkup('<div onload="alert(1)">x</div>')).toBeNull();
    expect(sanitizeSvgIconMarkup('<svg onload="alert(1)"/><svg onload="alert(2)"/>')).toBeNull();
    expect(sanitizeSvgIconMarkup("")).toBeNull();
    expect(sanitizeSvgIconMarkup("not markup")).toBeNull();
  });

  it("drops url()-based paint attributes and attribute-breakout attempts", () => {
    const clean = sanitizeSvgIconMarkup(
      '<svg fill="url(https://evil.test/x)" stroke="url(#g)" viewBox="0 0 24 24" ' +
        'data-x="1" onload="alert(1)"><path d="M0 0" fill="url(#p)"/></svg>',
    );
    expect(clean).not.toBeNull();
    const host = document.createElement("div");
    host.innerHTML = clean ?? "";
    assertNoDangerousMarkup(host);
    expect(host.querySelector("svg")?.getAttribute("fill")).toBeNull();
    expect(host.querySelector("svg")?.getAttribute("stroke")).toBeNull();
    expect(host.querySelector("path")?.getAttribute("fill")).toBeNull();
  });
});

describe.each(ICON_COMPONENTS)("SidebarPanelIcon (%s)", (_name, Component) => {
  it("never injects on* handlers, href, style or foreignObject from iconSvg", async () => {
    const host = await renderIcon(Component, MALICIOUS_ICON);
    assertNoDangerousMarkup(host);
    const svg = host.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(host.querySelector("path")?.getAttribute("d")).toBe("M2 2h20");
  });

  it("renders safe geometry from legitimate plugin icon markup", async () => {
    const host = await renderIcon(Component, BUILTIN_LIKE_ICON);
    assertNoDangerousMarkup(host);
    expect(host.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(host.querySelector("rect")?.getAttribute("width")).toBe("18");
    expect(host.querySelector("circle")?.getAttribute("cx")).toBe("8.5");
    expect(host.querySelector("line")?.getAttribute("x2")).toBe("3");
    expect(host.querySelector("polyline")?.getAttribute("points")).toBe("1,2 3,4 5,6");
    expect(host.querySelector("g")?.getAttribute("opacity")).toBe("0.5");
  });

  it("falls back to the title letter for invalid icon markup", async () => {
    for (const invalid of [
      '<div onload="alert(1)">x</div>',
      '<svg onload="alert(1)"/><svg onload="alert(2)"/>',
      "",
    ]) {
      const host = await renderIcon(Component, invalid);
      expect(host.querySelector("svg")).toBeNull();
      expect(host.textContent).toBe("N");
      expect(host.innerHTML).not.toMatch(/onload/i);
    }
  });
});
