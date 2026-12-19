// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  invoke.mockReset();
  delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.resetModules();
});

const flagged = {
  flagged: true,
  offline: true,
  recallOnDataAccess: false,
  recallOnOpen: false,
  reparsePoint: false,
  scanned: 3,
};
const clean = {
  flagged: false,
  offline: false,
  recallOnDataAccess: false,
  recallOnOpen: false,
  reparsePoint: false,
  scanned: 3,
};

it("pure verdict treats only flagged reports as warnings", async () => {
  const { isCloudPlaceholder } = await import("@core/cloudGuard");
  expect(isCloudPlaceholder(null)).toBe(false);
  expect(isCloudPlaceholder(undefined)).toBe(false);
  expect(isCloudPlaceholder(clean)).toBe(false);
  expect(isCloudPlaceholder(flagged)).toBe(true);
});

it("shows the banner when the probe flags a placeholder, then dismisses", async () => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invoke.mockResolvedValue(flagged);
  const mod = await import("@core/cloudGuard");
  await mod.refreshCloudStatus();
  expect(mod.cloudWarning.get().visible).toBe(true);
  mod.dismissCloudWarning();
  expect(mod.cloudWarning.get().visible).toBe(false);
});

it("stays quiet on a clean report and on probe failure", async () => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invoke.mockResolvedValue(clean);
  const mod = await import("@core/cloudGuard");
  await mod.refreshCloudStatus();
  expect(mod.cloudWarning.get().visible).toBe(false);

  invoke.mockRejectedValue(new Error("probe down"));
  await mod.refreshCloudStatus();
  expect(mod.cloudWarning.get().visible).toBe(false);
});

it("does not probe outside Tauri", async () => {
  const mod = await import("@core/cloudGuard");
  await mod.refreshCloudStatus();
  expect(invoke).not.toHaveBeenCalled();
});

it("re-probes when a vault reloads", async () => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invoke.mockResolvedValue(clean);
  const { EventBus } = await import("@core/events");
  const mod = await import("@core/cloudGuard");
  const bus = new EventBus();
  await mod.initCloudGuard(bus);
  expect(invoke).toHaveBeenCalledTimes(1);
  bus.emit("vault:changed", { reason: "load" });
  await new Promise((r) => setTimeout(r, 0));
  expect(invoke).toHaveBeenCalledTimes(2);
});
