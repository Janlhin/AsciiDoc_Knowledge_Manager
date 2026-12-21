// @vitest-environment jsdom
/**
 * Backup / restore folder grant dialogs.
 *
 * These wrappers collapse "user cancelled", "grant denied" and an actual
 * IPC/backend call failure into a single null. The failure path must still
 * leave a console.error trail; these tests pin that logging.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { pickBackupDir, resolveBackupDir, restorePickDir } from "@core/backup";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const GRANT = { token: "grant-token", dir: "C:/Vaults/Backups" };

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  invoke.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

it("pickBackupDir passes through a granted folder", async () => {
  invoke.mockResolvedValue(GRANT);
  await expect(pickBackupDir(null)).resolves.toEqual(GRANT);
  expect(invoke).toHaveBeenCalledWith("export_pick_backup_dir", { current: undefined });
});

it("pickBackupDir returns null and logs when its IPC call fails", async () => {
  invoke.mockRejectedValue(new Error("backend down"));
  await expect(pickBackupDir(null)).resolves.toBeNull();
  expect(errorSpy).toHaveBeenCalledWith("[backup] pickBackupDir failed", expect.any(Error));
});

it("resolveBackupDir passes through a granted folder", async () => {
  invoke.mockResolvedValue(GRANT);
  await expect(resolveBackupDir("C:/Vaults/Backups")).resolves.toEqual(GRANT);
  expect(invoke).toHaveBeenCalledWith("export_resolve_backup_dir", { dir: "C:/Vaults/Backups" });
});

it("resolveBackupDir returns null and logs when its IPC call fails", async () => {
  invoke.mockRejectedValue(new Error("backend down"));
  await expect(resolveBackupDir("C:/Vaults/Backups")).resolves.toBeNull();
  expect(errorSpy).toHaveBeenCalledWith("[backup] resolveBackupDir failed", expect.any(Error));
});

it("restorePickDir passes through a granted folder", async () => {
  invoke.mockResolvedValue(GRANT);
  await expect(restorePickDir(null)).resolves.toEqual(GRANT);
  expect(invoke).toHaveBeenCalledWith("restore_pick_dir", { current: undefined });
});

it("restorePickDir returns null and logs when its IPC call fails", async () => {
  invoke.mockRejectedValue(new Error("backend down"));
  await expect(restorePickDir(null)).resolves.toBeNull();
  expect(errorSpy).toHaveBeenCalledWith("[backup] restorePickDir failed", expect.any(Error));
});
