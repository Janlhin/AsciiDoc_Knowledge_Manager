// @vitest-environment jsdom
/**
 * Issue #480 — append-only ring buffer behind the compatibility diagnostics
 * panel. `drainGaps()` stays destructive (loader semantics untouched); the gap
 * log is read without consuming, bounded by `adkm.compat.gapLogLimit`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPAT_GAP_LOG_LIMIT_KEY,
  DEFAULT_COMPAT_GAP_LOG_LIMIT,
  MAX_COMPAT_GAP_LOG_LIMIT,
  compatGapLogLimit,
  normalizeCompatGapLogLimit,
  setCompatGapLogLimit,
} from "@core/compatGapLogLimit";
import {
  drainGaps,
  getGapLog,
  obsidianGapLog,
  reportGap,
  resetGaps,
} from "@compat/obsidian/gaps";

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.clear();
  setCompatGapLogLimit(DEFAULT_COMPAT_GAP_LOG_LIMIT);
  localStorage.clear();
  resetGaps();
  warn?.mockRestore();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  setCompatGapLogLimit(DEFAULT_COMPAT_GAP_LOG_LIMIT);
  resetGaps();
  localStorage.clear();
});

describe("compat gap ring buffer (#480)", () => {
  it("defaults the gap log limit to 200 and exposes the setting key", () => {
    expect(DEFAULT_COMPAT_GAP_LOG_LIMIT).toBe(200);
    expect(COMPAT_GAP_LOG_LIMIT_KEY).toBe("adkm.compat.gapLogLimit");
    expect(compatGapLogLimit.get()).toBe(200);
    expect(localStorage.getItem(COMPAT_GAP_LOG_LIMIT_KEY)).toBeNull();
  });

  it("appends gaps without consuming them while drainGaps stays destructive", () => {
    reportGap("Vault", "Vault.createFolder", "not implemented");
    reportGap("dataview", "Plugin.registerView");
    const expected = [
      { scope: "Vault", api: "Vault.createFolder", detail: "not implemented" },
      { scope: "dataview", api: "Plugin.registerView", detail: undefined },
    ];
    const snapshot = getGapLog();
    expect(snapshot).toEqual(expected);
    expect(obsidianGapLog.get()).toEqual(expected);

    expect(drainGaps()).toHaveLength(2);
    expect(drainGaps()).toEqual([]);
    // the log survives the loader's destructive drain, unchanged
    expect(getGapLog()).toEqual(expected);
    expect(obsidianGapLog.get()).toEqual(expected);
  });

  it("warns once per (scope, api) and logs each gap once", () => {
    reportGap("Vault", "Vault.trash");
    reportGap("Vault", "Vault.trash");
    reportGap("Vault", "Vault.rename");
    expect(getGapLog().map((g) => g.api)).toEqual(["Vault.trash", "Vault.rename"]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("bounds the ring to the configured limit, overwriting the oldest entries", () => {
    setCompatGapLogLimit(3);
    for (let i = 1; i <= 5; i += 1) reportGap("Scope", `api-${i}`);
    expect(getGapLog().map((g) => g.api)).toEqual(["api-3", "api-4", "api-5"]);
    expect(obsidianGapLog.get().map((g) => g.api)).toEqual(["api-3", "api-4", "api-5"]);
  });

  it("keeps the newest 200 entries by default", () => {
    for (let i = 0; i < 205; i += 1) reportGap("Bulk", `api-${i}`);
    const log = getGapLog();
    expect(log).toHaveLength(200);
    expect(log[0]?.api).toBe("api-5");
    expect(log[199]?.api).toBe("api-204");
  });

  it("trims an existing log when the limit is lowered and notifies subscribers", () => {
    for (let i = 1; i <= 5; i += 1) reportGap("Scope", `api-${i}`);
    const listener = vi.fn();
    const unsubscribe = obsidianGapLog.subscribe(listener);
    setCompatGapLogLimit(2);
    expect(getGapLog().map((g) => g.api)).toEqual(["api-4", "api-5"]);
    expect(obsidianGapLog.get().map((g) => g.api)).toEqual(["api-4", "api-5"]);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  it("persists adkm.compat.gapLogLimit and clamps / normalizes values", () => {
    expect(setCompatGapLogLimit(50)).toBe(50);
    expect(localStorage.getItem(COMPAT_GAP_LOG_LIMIT_KEY)).toBe("50");
    expect(compatGapLogLimit.get()).toBe(50);

    expect(setCompatGapLogLimit(0)).toBe(1);
    expect(setCompatGapLogLimit(-10)).toBe(1);
    expect(setCompatGapLogLimit(999_999)).toBe(MAX_COMPAT_GAP_LOG_LIMIT);
    expect(setCompatGapLogLimit(Number.NaN)).toBe(DEFAULT_COMPAT_GAP_LOG_LIMIT);

    expect(normalizeCompatGapLogLimit("abc")).toBe(DEFAULT_COMPAT_GAP_LOG_LIMIT);
    expect(normalizeCompatGapLogLimit("")).toBe(DEFAULT_COMPAT_GAP_LOG_LIMIT);
    expect(normalizeCompatGapLogLimit(null)).toBe(DEFAULT_COMPAT_GAP_LOG_LIMIT);
    expect(normalizeCompatGapLogLimit("12")).toBe(12);
    expect(normalizeCompatGapLogLimit("0")).toBe(1);
    expect(normalizeCompatGapLogLimit(7.9)).toBe(7);
  });

  it("clears the ring on resetGaps (per-load diagnostics)", () => {
    reportGap("Vault", "Vault.trash");
    expect(getGapLog()).toHaveLength(1);
    resetGaps();
    expect(getGapLog()).toEqual([]);
    expect(obsidianGapLog.get()).toEqual([]);
    // warn-once resets with it: the same gap is reported again in the new load
    reportGap("Vault", "Vault.trash");
    expect(getGapLog()).toHaveLength(1);
  });
});
