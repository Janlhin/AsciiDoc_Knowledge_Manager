// @vitest-environment jsdom
/**
 * Issue #448 regression — local ZIP backup and encrypted backup must catch
 * thrown backend errors (Tauri IO / keyring) and show a user-visible notice,
 * while still resetting their busy state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { BackupSettings } from "@core/backup";

const mocks = vi.hoisted(() => ({
  resolveBackupDir: vi.fn(),
  runBackup: vi.fn(),
  runEncryptedBackup: vi.fn(),
  tauriBackupIO: vi.fn(() => ({})),
}));

vi.doMock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.doMock("@app/AppContext", () => ({
  useApp: () => ({ vault: { getVaultPath: () => "/vault" } }),
}));
vi.doMock("@core/vault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/vault")>();
  return { ...actual, isTauri: () => false };
});
vi.doMock("@core/backup/backupCrypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/backup/backupCrypto")>();
  return { ...actual, generateRecoveryCode: () => "CODE-TEST" };
});
vi.doMock("@core/backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/backup")>();
  return {
    ...actual,
    resolveBackupDir: mocks.resolveBackupDir,
    runBackup: mocks.runBackup,
    runEncryptedBackup: mocks.runEncryptedBackup,
    tauriBackupIO: mocks.tauriBackupIO,
  };
});

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let backupSettings: {
  get: () => BackupSettings;
  set: (next: BackupSettings) => void;
};

function byTestId(id: string): HTMLElement {
  const el = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`missing element: ${id}`);
  return el;
}

async function click(id: string) {
  await act(async () => {
    byTestId(id).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInput(id: string, value: string) {
  const input = byTestId(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("no input value setter");
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.tauriBackupIO.mockReturnValue({});
  const react = await import("react");
  act = react.act;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const backup = await import("@core/backup");
  backupSettings = backup.backupSettings;
  backupSettings.set({
    dir: "/backups",
    dirToken: "tok",
    keep: 5,
    lastAt: null,
    lastName: null,
    schedule: { enabled: false, frequency: "daily", weekday: 0, hour: 2, minute: 0 },
  });
  const { BackupSection } = await import("@features/settings/BackupSection");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = (await import("react-dom/client")).createRoot(host);
  await act(async () => {
    root.render(react.createElement(BackupSection));
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("issue #448 — BackupSection surfaces thrown backend errors", () => {
  it("shows backup.failed when resolveBackupDir throws in LocalZipBlock.run", async () => {
    mocks.resolveBackupDir.mockRejectedValue(new Error("keyring unavailable"));
    await click("backup-zip-run");
    expect(byTestId("backup-zip-note").textContent).toContain("Backup failed: keyring unavailable");
    expect((byTestId("backup-zip-run") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows backup.failed when runBackup throws in LocalZipBlock.run", async () => {
    mocks.resolveBackupDir.mockResolvedValue({ dir: "/backups", token: "tok" });
    mocks.runBackup.mockRejectedValue(new Error("disk full"));
    await click("backup-zip-run");
    expect(byTestId("backup-zip-note").textContent).toContain("Backup failed: disk full");
    expect((byTestId("backup-zip-run") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows backup.encryptFailed when resolveBackupDir throws in onEncrypt", async () => {
    setInput("settings-backup-encrypt-pw", "secret");
    mocks.resolveBackupDir.mockRejectedValue(new Error("keyring locked"));
    await click("settings-backup-encrypt-btn");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Encrypted backup failed: keyring locked");
    expect((byTestId("settings-backup-encrypt-btn") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows backup.encryptFailed when runEncryptedBackup throws in onEncrypt", async () => {
    setInput("settings-backup-encrypt-pw", "secret");
    mocks.resolveBackupDir.mockResolvedValue({ dir: "/backups", token: "tok" });
    mocks.runEncryptedBackup.mockRejectedValue(new Error("tauri IO error"));
    await click("settings-backup-encrypt-btn");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Encrypted backup failed: tauri IO error");
    expect((byTestId("settings-backup-encrypt-btn") as HTMLButtonElement).disabled).toBe(false);
  });
});
