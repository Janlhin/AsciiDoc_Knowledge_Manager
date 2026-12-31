// @vitest-environment jsdom
/**
 * Issue #429 — boot must not pin `--font-text` to the default UI stack.
 * With no text font set, note prose inherits the custom interface font via the
 * CSS `var(--font-text, var(--font-interface, ...))` chain; with a text font
 * set at boot, its fallback must match `setTextFont` (interface before default).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const INTERFACE_FONT_KEY = "geode.interfaceFont";
const TEXT_FONT_KEY = "geode.textFont";
const STACK_INTERFACE = '"Segoe UI", -apple-system, system-ui, sans-serif';

async function loadAppearance() {
  vi.resetModules();
  return await import("@core/appearance");
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.style.cssText = "";
});

describe("font fallback chain on boot (#429)", () => {
  it("leaves --font-text unset at boot so a custom interface font reaches note prose", async () => {
    localStorage.setItem(INTERFACE_FONT_KEY, "My UI Font");
    const { applyAppearanceSettings } = await loadAppearance();
    applyAppearanceSettings();

    expect(document.documentElement.style.getPropertyValue("--font-interface")).toBe(
      `"My UI Font", ${STACK_INTERFACE}`,
    );
    expect(document.documentElement.style.getPropertyValue("--font-text")).toBe("");
    // Both editor and reading-view prose resolve `--font-text` through `--font-interface`.
    const editor = read("../src/features/editor/editor.scss");
    expect(editor).toContain(
      'var(--font-text, var(--font-interface, "Segoe UI", -apple-system, system-ui, sans-serif))',
    );
    expect(
      editor.match(/var\(--font-text, var\(--font-interface,/g)?.length,
    ).toBe(2);
  });

  it("uses the same interface fallback for --font-text at boot as setTextFont does", async () => {
    localStorage.setItem(INTERFACE_FONT_KEY, "My UI Font");
    localStorage.setItem(TEXT_FONT_KEY, "My Prose Font");
    const { applyAppearanceSettings, setTextFont } = await loadAppearance();
    applyAppearanceSettings();
    const bootValue = document.documentElement.style.getPropertyValue("--font-text");

    expect(bootValue).toBe(`"My Prose Font", var(--font-interface, ${STACK_INTERFACE})`);

    setTextFont("My Prose Font");
    expect(document.documentElement.style.getPropertyValue("--font-text")).toBe(bootValue);
  });

  it("drops the --font-text override when the text font is cleared", async () => {
    localStorage.setItem(INTERFACE_FONT_KEY, "My UI Font");
    localStorage.setItem(TEXT_FONT_KEY, "My Prose Font");
    const { applyAppearanceSettings, setTextFont } = await loadAppearance();
    applyAppearanceSettings();
    expect(document.documentElement.style.getPropertyValue("--font-text")).not.toBe("");

    setTextFont("");
    expect(document.documentElement.style.getPropertyValue("--font-text")).toBe("");
    expect(localStorage.getItem(TEXT_FONT_KEY)).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--font-interface")).toContain(
      '"My UI Font"',
    );
  });
});
