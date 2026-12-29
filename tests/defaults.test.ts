// @vitest-environment jsdom
/**
 * Issue #259 / #260 / #262 — pin the three new out-of-box defaults and the
 * "explicit user preference wins" upgrade contract.
 *
 * Each case reloads the setting modules via vi.resetModules() so the
 * localStorage-backed Stores re-read their initial values from scratch.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

async function loadDefaults() {
  vi.resetModules();
  const appearance = await import("../src/core/appearance");
  const readableWidth = await import("../src/core/readableWidth");
  const hover = await import("../src/core/hover");
  const { builtinDefaultEnabledMap } = await import("../src/features/settings/corePluginRows");
  return { ...appearance, ...readableWidth, ...hover, builtinDefaultEnabledMap };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("out-of-box defaults (#259, #260, #262)", () => {
  it("shows line numbers by default; explicit OFF persists (#259)", async () => {
    const first = await loadDefaults();
    expect(first.showLineNumbers.get()).toBe(true);

    localStorage.setItem("geode.showLineNumbers", "false");
    const off = await loadDefaults();
    expect(off.showLineNumbers.get()).toBe(false);

    localStorage.setItem("geode.showLineNumbers", "true");
    const on = await loadDefaults();
    expect(on.showLineNumbers.get()).toBe(true);
  });

  it("uses a 70em readable line width by default; explicit width persists (#260)", async () => {
    const first = await loadDefaults();
    expect(first.READABLE_LINE_WIDTH_DEFAULT).toBe(70);
    expect(first.readableLineWidth.get()).toBe(70);
    expect(first.readableLineLength.get()).toBe(true);

    localStorage.setItem("geode.readableLineWidth", "52");
    const custom = await loadDefaults();
    expect(custom.readableLineWidth.get()).toBe(52);

    // CSS fallbacks must agree with the TS default when --readable-line-width is unset.
    expect(read("../src/features/editor/editor.scss")).toContain("var(--readable-line-width, 70em)");
    expect(read("../src/features/editor/cmExtensions.ts")).toContain(
      "var(--readable-line-width, 70em)",
    );
    expect(read("../src/features/editor/editor.scss")).not.toContain(
      "var(--readable-line-width, 46em)",
    );
  });

  it("disables page preview by default; only explicit true opts in (#262)", async () => {
    const first = await loadDefaults();
    expect(first.pagePreviewEnabled.get()).toBe(false);
    expect(first.builtinDefaultEnabledMap()["page-preview"]).toBe(false);

    localStorage.setItem("geode.pagePreviewEnabled", "true");
    const on = await loadDefaults();
    expect(on.pagePreviewEnabled.get()).toBe(true);

    localStorage.setItem("geode.pagePreviewEnabled", "false");
    const off = await loadDefaults();
    expect(off.pagePreviewEnabled.get()).toBe(false);

    localStorage.setItem("geode.pagePreviewEnabled", "1");
    const other = await loadDefaults();
    expect(other.pagePreviewEnabled.get()).toBe(false);
  });
});
