// @vitest-environment jsdom
/**
 * Issue #297 — Quick switcher "Show all file types" defaults to ON.
 * Verifies the fresh-install default and that an explicit opt-out is preserved.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "geode.switcherShowAllTypes";

async function loadAppearance() {
  vi.resetModules();
  return await import("@core/appearance");
}

beforeEach(() => {
  localStorage.clear();
});

describe("switcherShowAllTypes default (#297)", () => {
  it("is ON for fresh installs and persisted settings with no explicit value", async () => {
    const { switcherShowAllTypes } = await loadAppearance();
    expect(switcherShowAllTypes.get()).toBe(true);
  });

  it("honours an explicit opt-out after reload", async () => {
    const first = await loadAppearance();
    first.setSwitcherShowAllTypes(false);
    expect(localStorage.getItem(KEY)).toBe("false");

    const reloaded = await loadAppearance();
    expect(reloaded.switcherShowAllTypes.get()).toBe(false);
  });

  it("restores ON when the user switches back on", async () => {
    const { setSwitcherShowAllTypes, switcherShowAllTypes } = await loadAppearance();
    setSwitcherShowAllTypes(false);
    expect(switcherShowAllTypes.get()).toBe(false);
    setSwitcherShowAllTypes(true);
    expect(switcherShowAllTypes.get()).toBe(true);
    expect(localStorage.getItem(KEY)).toBe("true");
  });
});
