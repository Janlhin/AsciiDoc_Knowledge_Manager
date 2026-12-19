// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  invoke.mockReset();
  delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.resetModules();
});

it("does not signal outside Tauri", async () => {
  const mod = await import("@core/windowReady");
  await mod.reportWindowReady();
  expect(invoke).not.toHaveBeenCalled();
});

it("sends the ready signal once inside Tauri", async () => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const mod = await import("@core/windowReady");
  await mod.reportWindowReady();
  await mod.reportWindowReady();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenLastCalledWith("window_ready");
});

it("swallows an IPC failure so the backend fallback still applies", async () => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invoke.mockRejectedValue(new Error("ipc down"));
  const mod = await import("@core/windowReady");
  await expect(mod.reportWindowReady()).resolves.toBeUndefined();
});
