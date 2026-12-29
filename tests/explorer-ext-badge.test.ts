// @vitest-environment jsdom
/**
 * Issue #205 — `.md` notes show the `MD` extension badge by default, consistent
 * with `ADOC` (ADKM treats both as first-class note types). The
 * "Detect all file extensions" setting keeps its existing semantics: OFF hides
 * only the `.md` badge on notes while other extensions remain visible.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shouldShowExtensionBadge } from "../src/features/explorer/Explorer";

const DETECT_ALL_EXT_KEY = "geode.detectAllExtensions";

async function loadAppearance() {
  vi.resetModules();
  return import("@core/appearance");
}

beforeEach(() => {
  localStorage.clear();
});

describe("Explorer extension badge (#205)", () => {
  it("shows the MD badge by default", async () => {
    const { detectAllExtensions } = await loadAppearance();
    expect(detectAllExtensions.get()).toBe(true);
  });

  it("persists the toggle and restores it on reload", async () => {
    const first = await loadAppearance();
    first.setDetectAllExtensions(false);
    expect(localStorage.getItem(DETECT_ALL_EXT_KEY)).toBe("false");

    const second = await loadAppearance();
    expect(second.detectAllExtensions.get()).toBe(false);
    second.setDetectAllExtensions(true);
    expect(localStorage.getItem(DETECT_ALL_EXT_KEY)).toBe("true");

    const third = await loadAppearance();
    expect(third.detectAllExtensions.get()).toBe(true);
  });

  it("renders MD/ADOC badges by default and hides only MD when the setting is off", () => {
    expect(shouldShowExtensionBadge("md", true)).toBe(true);
    expect(shouldShowExtensionBadge("adoc", true)).toBe(true);
    expect(shouldShowExtensionBadge("png", true)).toBe(true);
    expect(shouldShowExtensionBadge("", true)).toBe(false);

    expect(shouldShowExtensionBadge("md", false)).toBe(false);
    expect(shouldShowExtensionBadge("adoc", false)).toBe(true);
    expect(shouldShowExtensionBadge("png", false)).toBe(true);
    expect(shouldShowExtensionBadge("", false)).toBe(false);
  });
});
