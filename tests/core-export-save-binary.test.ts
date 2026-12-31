// @vitest-environment jsdom
/**
 * #400 — binary save channel for the batch HTML site ZIP.
 * Desktop: `export_save_binary` (base64 payload) with saved/cancelled parity
 * to `export_save_text` (#417). Browser: Blob download of the exact bytes.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveBinaryFile } from "@core/export";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const bytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 250, 251, 252]);
const opts = {
  suggestedName: "50 Project.zip",
  filterName: "ZIP",
  extensions: ["zip"],
  mime: "application/zip",
};

const createObjectURL = vi.fn(() => "blob:export-zip");
const revokeObjectURL = vi.fn();

beforeEach(() => {
  (window as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true, writable: true });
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

it("reports saved when the desktop backend returns the written archive path", async () => {
  invoke.mockResolvedValue("C:/Vaults/Out/50 Project.zip");
  await expect(saveBinaryFile(bytes, opts)).resolves.toBe("saved");
  expect(invoke).toHaveBeenCalledWith("export_save_binary", {
    suggestedName: "50 Project.zip",
    filterName: "ZIP",
    extensions: ["zip"],
    data: btoa(String.fromCharCode(...bytes)),
  });
});

it("reports cancelled when the desktop dialog is dismissed", async () => {
  invoke.mockResolvedValue(null);
  await expect(saveBinaryFile(bytes, opts)).resolves.toBe("cancelled");
});

it("downloads a Blob of the exact bytes in the browser", async () => {
  delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await expect(saveBinaryFile(bytes, opts)).resolves.toBe("saved");
  expect(invoke).not.toHaveBeenCalled();
  expect(click).toHaveBeenCalledOnce();
  const anchor = document.querySelector('[data-testid="export-download"]') as HTMLAnchorElement;
  expect(anchor.download).toBe("50 Project.zip");
  expect(anchor.getAttribute("href")).toBe("blob:export-zip");
  const blob = createObjectURL.mock.calls[0][0] as Blob;
  expect(blob.type).toBe("application/zip");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  click.mockRestore();
});
