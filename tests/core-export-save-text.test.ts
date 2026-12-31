// @vitest-environment jsdom
/**
 * #417: desktop save dialog result must distinguish "written" from "cancelled".
 * Rust's `Option<()>` serialized both `Some(())` and `None` to JSON `null`, so
 * every successful desktop export was reported as "cancelled".
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveTextFile } from "@core/export";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const opts = {
  suggestedName: "Welcome.html",
  filterName: "HTML",
  extensions: ["html"],
};

const createObjectURL = vi.fn(() => "blob:export");
const revokeObjectURL = vi.fn();

beforeEach(() => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURL,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: revokeObjectURL,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  invoke.mockReset();
  createObjectURL.mockReset();
  revokeObjectURL.mockReset();
  delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
  document.querySelector('[data-testid="export-download"]')?.remove();
});

it("reports saved when the desktop backend returns the written file path", async () => {
  invoke.mockResolvedValue("C:/Vaults/Notes/Welcome.html");
  await expect(saveTextFile("<p>hi</p>", opts)).resolves.toBe("saved");
  expect(invoke).toHaveBeenCalledWith("export_save_text", {
    suggestedName: "Welcome.html",
    filterName: "HTML",
    extensions: ["html"],
    content: "<p>hi</p>",
  });
});

it("reports cancelled when the desktop dialog is dismissed (null)", async () => {
  invoke.mockResolvedValue(null);
  await expect(saveTextFile("<p>hi</p>", opts)).resolves.toBe("cancelled");
});

it("reports cancelled when the desktop backend returns false", async () => {
  invoke.mockResolvedValue(false);
  await expect(saveTextFile("<p>hi</p>", opts)).resolves.toBe("cancelled");
});

it("reports saved in the browser via anchor download", async () => {
  delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await expect(saveTextFile("<p>hi</p>", opts)).resolves.toBe("saved");
  expect(document.querySelector('[data-testid="export-download"]')).not.toBeNull();
  expect(click).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
  click.mockRestore();
});
