// @vitest-environment jsdom
/**
 * Issue #403 — capability denial audit log.
 *
 * Covers: default/max setting (`geode.pluginDenialLogMax`, default 200),
 * timestamped entries persisted to localStorage, trimming the oldest entries
 * when the cap is exceeded or lowered, one-click clear / restore default,
 * defensive rehydration from corrupted storage, and deterministic timestamp
 * formatting.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PLUGIN_DENIAL_LOG_MAX,
  PLUGIN_DENIAL_LOG_KEY,
  PLUGIN_DENIAL_LOG_MAX_CAP,
  PLUGIN_DENIAL_LOG_MAX_KEY,
  clearPluginDenialLog,
  formatPluginDenialTime,
  normalizePluginDenialLogMax,
  pluginDenialLog,
  pluginDenialLogMax,
  recordPluginDenial,
  resetPluginDenialLogMax,
  setPluginDenialLogMax,
  type PluginDenialInput,
} from "@core/pluginDenialLog";

function input(n: number, overrides: Partial<PluginDenialInput> = {}): PluginDenialInput {
  return {
    pluginId: "ext-one",
    pluginName: "Ext One",
    source: "external",
    permission: "network",
    reason: "undeclared",
    at: 1_700_000_000_000 + n,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  clearPluginDenialLog();
  resetPluginDenialLogMax();
  localStorage.clear();
});

afterEach(() => {
  clearPluginDenialLog();
  resetPluginDenialLogMax();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("denial log setting: geode.pluginDenialLogMax", () => {
  it("uses the literal storage key and a default of 200", () => {
    expect(PLUGIN_DENIAL_LOG_MAX_KEY).toBe("geode.pluginDenialLogMax");
    expect(DEFAULT_PLUGIN_DENIAL_LOG_MAX).toBe(200);
    expect(pluginDenialLogMax.get()).toBe(200);
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBeNull();
  });

  it("normalizes user/stored values defensively", () => {
    expect(normalizePluginDenialLogMax(undefined)).toBe(200);
    expect(normalizePluginDenialLogMax(null)).toBe(200);
    expect(normalizePluginDenialLogMax("")).toBe(200);
    expect(normalizePluginDenialLogMax("abc")).toBe(200);
    expect(normalizePluginDenialLogMax(Number.NaN)).toBe(200);
    expect(normalizePluginDenialLogMax(Number.POSITIVE_INFINITY)).toBe(200);
    expect(normalizePluginDenialLogMax(0)).toBe(1);
    expect(normalizePluginDenialLogMax(-5)).toBe(1);
    expect(normalizePluginDenialLogMax(2.9)).toBe(2);
    expect(normalizePluginDenialLogMax("50")).toBe(50);
    expect(normalizePluginDenialLogMax(99999)).toBe(PLUGIN_DENIAL_LOG_MAX_CAP);
  });

  it("persists a new limit, trims an over-long log and restores the default", () => {
    for (let i = 0; i < 6; i += 1) recordPluginDenial(input(i));
    expect(pluginDenialLog.get()).toHaveLength(6);

    expect(setPluginDenialLogMax(3)).toBe(3);
    expect(pluginDenialLogMax.get()).toBe(3);
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBe("3");
    expect(pluginDenialLog.get().map((e) => e.at)).toEqual([
      1_700_000_000_003, 1_700_000_000_004, 1_700_000_000_005,
    ]);

    expect(setPluginDenialLogMax(0)).toBe(1);
    expect(pluginDenialLogMax.get()).toBe(1);
    expect(pluginDenialLog.get()).toHaveLength(1);

    resetPluginDenialLogMax();
    expect(pluginDenialLogMax.get()).toBe(DEFAULT_PLUGIN_DENIAL_LOG_MAX);
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBe(
      String(DEFAULT_PLUGIN_DENIAL_LOG_MAX),
    );
  });

  it("reset to default trims entries above the default cap", () => {
    setPluginDenialLogMax(201);
    for (let i = 0; i < 205; i += 1) recordPluginDenial(input(i));
    expect(pluginDenialLog.get()).toHaveLength(201);

    resetPluginDenialLogMax();
    expect(pluginDenialLog.get()).toHaveLength(200);
    expect(pluginDenialLog.get()[0].at).toBe(1_700_000_000_005);
  });
});

describe("recordPluginDenial", () => {
  it("appends a timestamped entry, persists it, and returns the stored record", () => {
    const before = Date.now();
    const stored = recordPluginDenial({
      pluginId: "ext-a",
      pluginName: "Ext A",
      source: "external",
      permission: "vault.write",
      reason: "revoked",
    });
    expect(typeof stored.at).toBe("number");
    expect(stored.at).toBeGreaterThanOrEqual(before);
    expect(stored.at).toBeLessThanOrEqual(Date.now());
    expect(pluginDenialLog.get()).toHaveLength(1);
    expect(pluginDenialLog.get()[0]).toEqual(stored);

    const persisted = JSON.parse(localStorage.getItem(PLUGIN_DENIAL_LOG_KEY) ?? "[]") as unknown[];
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      pluginId: "ext-a",
      pluginName: "Ext A",
      source: "external",
      permission: "vault.write",
      reason: "revoked",
    });
  });

  it("respects an explicit timestamp and keeps chronological append order", () => {
    recordPluginDenial(input(2));
    recordPluginDenial(input(0));
    recordPluginDenial(input(1, { permission: "clipboard", reason: "revoked" }));
    expect(pluginDenialLog.get().map((e) => e.at)).toEqual([
      1_700_000_000_002, 1_700_000_000_000, 1_700_000_000_001,
    ]);
  });

  it("keeps only the newest entries once the cap is exceeded", () => {
    setPluginDenialLogMax(3);
    for (let i = 0; i < 5; i += 1) recordPluginDenial(input(i));
    expect(pluginDenialLog.get().map((e) => e.at)).toEqual([
      1_700_000_000_002, 1_700_000_000_003, 1_700_000_000_004,
    ]);
    const persisted = JSON.parse(localStorage.getItem(PLUGIN_DENIAL_LOG_KEY) ?? "[]") as Array<{
      at: number;
    }>;
    expect(persisted.map((e) => e.at)).toEqual([
      1_700_000_000_002, 1_700_000_000_003, 1_700_000_000_004,
    ]);
  });

  it("clears every entry and persists the empty log", () => {
    recordPluginDenial(input(0));
    recordPluginDenial(input(1));
    clearPluginDenialLog();
    expect(pluginDenialLog.get()).toEqual([]);
    expect(localStorage.getItem(PLUGIN_DENIAL_LOG_KEY)).toBe("[]");
  });
});

describe("rehydration from storage", () => {
  it("restores the log and the configured limit in a fresh module instance", async () => {
    setPluginDenialLogMax(7);
    recordPluginDenial(input(0, { pluginId: "ext-persisted", reason: "revoked", permission: "clipboard" }));
    vi.resetModules();
    const fresh = await import("@core/pluginDenialLog");
    expect(fresh.pluginDenialLogMax.get()).toBe(7);
    expect(fresh.pluginDenialLog.get()).toEqual([
      expect.objectContaining({
        pluginId: "ext-persisted",
        permission: "clipboard",
        reason: "revoked",
        at: 1_700_000_000_000,
      }),
    ]);
  });

  it("drops malformed stored entries and falls back on invalid limits", async () => {
    localStorage.setItem(PLUGIN_DENIAL_LOG_MAX_KEY, "not-a-number");
    localStorage.setItem(
      PLUGIN_DENIAL_LOG_KEY,
      JSON.stringify([
        null,
        { at: "yesterday", pluginId: "x", permission: "network", reason: "undeclared" },
        { at: 5, pluginId: "", permission: "network", reason: "undeclared" },
        { at: 6, pluginId: "x", permission: "shell", reason: "undeclared" },
        { at: 7, pluginId: "x", permission: "network", reason: "bogus" },
        { at: 8, pluginId: "ok", source: "external", permission: "network", reason: "undeclared" },
      ]),
    );
    vi.resetModules();
    const fresh = await import("@core/pluginDenialLog");
    expect(fresh.pluginDenialLogMax.get()).toBe(200);
    expect(fresh.pluginDenialLog.get()).toEqual([
      { at: 8, pluginId: "ok", source: "external", permission: "network", reason: "undeclared" },
    ]);
  });

  it("survives a corrupted log payload", async () => {
    localStorage.setItem(PLUGIN_DENIAL_LOG_KEY, "not json");
    vi.resetModules();
    const fresh = await import("@core/pluginDenialLog");
    expect(fresh.pluginDenialLog.get()).toEqual([]);
  });
});

describe("formatPluginDenialTime", () => {
  it("formats epoch milliseconds as a stable local YYYY-MM-DD HH:mm:ss timestamp", () => {
    const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatPluginDenialTime(at)).toBe("2026-01-02 03:04:05");
    const later = new Date(2026, 11, 31, 23, 59, 58).getTime();
    expect(formatPluginDenialTime(later)).toBe("2026-12-31 23:59:58");
  });
});
