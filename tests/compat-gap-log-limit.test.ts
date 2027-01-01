// @vitest-environment jsdom
/**
 * Issue #480 — `adkm.compat.gapLogLimit` persisted setting: initial read from
 * localStorage (default 200, invalid values fall back).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("adkm.compat.gapLogLimit persisted read (#480)", () => {
  it("defaults to 200 when unset", async () => {
    const mod = await import("@core/compatGapLogLimit");
    expect(mod.compatGapLogLimit.get()).toBe(200);
  });

  it("restores a persisted limit", async () => {
    localStorage.setItem("adkm.compat.gapLogLimit", "12");
    const mod = await import("@core/compatGapLogLimit");
    expect(mod.compatGapLogLimit.get()).toBe(12);
  });

  it("falls back to the default for non-numeric or empty persisted values", async () => {
    localStorage.setItem("adkm.compat.gapLogLimit", "not-a-number");
    const mod = await import("@core/compatGapLogLimit");
    expect(mod.compatGapLogLimit.get()).toBe(200);
  });

  it("clamps persisted out-of-range values", async () => {
    localStorage.setItem("adkm.compat.gapLogLimit", "0");
    const mod = await import("@core/compatGapLogLimit");
    expect(mod.compatGapLogLimit.get()).toBe(1);
  });
});
