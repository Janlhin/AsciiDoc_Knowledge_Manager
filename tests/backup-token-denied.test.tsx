// @vitest-environment jsdom
/**
 * Issue #441 — a declined OS keychain unlock must not be mistaken for a missing
 * backup token, and "Check connection" must not silently run with a null token.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings, gitBackupSettings, saveGitBackupSettings } from "@core/backup/gitBackup";

const mock = vi.hoisted(() => ({
  secretGet: vi.fn(),
  secretSet: vi.fn(),
  secretDelete: vi.fn(),
  confirmAction: vi.fn(),
  getJson: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("@app/AppContext", () => ({
  useApp: () => ({ vault: { getVaultPath: () => "/vault" } }),
}));
vi.mock("@core/vault", () => ({ isTauri: () => true }));
vi.mock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
vi.mock("@core/llm/secrets", () => ({
  secretGet: mock.secretGet,
  secretSet: mock.secretSet,
  secretDelete: mock.secretDelete,
}));
vi.mock("@core/confirm", () => ({ confirmAction: mock.confirmAction }));
vi.mock("@core/backup/gitBackupTauri", () => ({
  tauriRepoApi: () => ({ getJson: mock.getJson }),
  tauriGitRunner: () => ({
    probe: mock.probe,
    prepare: vi.fn(),
    exec: vi.fn(),
    scanLarge: vi.fn(),
  }),
}));

import { BackupSection } from "../src/features/settings/BackupSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DENIED = "Access to stored API keys was not approved";
let host: HTMLDivElement;
let root: Root;

function click(testId: string): Promise<void> {
  const el = host.querySelector(`[data-testid="${testId}"]`);
  if (!(el instanceof HTMLButtonElement)) throw new Error(`missing button ${testId}`);
  return act(async () => {
    el.click();
  });
}

function note(): string {
  return host.querySelector('[data-testid="backup-note-github"]')?.textContent ?? "";
}

beforeEach(async () => {
  localStorage.clear();
  const cfg = defaultSettings();
  cfg.remotes.github = { ...cfg.remotes.github, enabled: true, url: "owner/repo", hasToken: true };
  saveGitBackupSettings(cfg);
  vi.clearAllMocks();
  mock.probe.mockResolvedValue({ found: true, path: "", version: "2.0", error: null });
  mock.getJson.mockResolvedValue({ status: 200, body: { private: true } });
  mock.confirmAction.mockResolvedValue(true);
  mock.secretGet.mockRejectedValue(new Error(DENIED));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<BackupSection />);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
});

describe("issue #441: declined keychain unlock on remote backup", () => {
  it("runOne keeps hasToken true and reports an independent token-denied reason", async () => {
    await click("backup-run-github");

    expect(gitBackupSettings.get().remotes.github.hasToken).toBe(true);
    expect(gitBackupSettings.get().remotes.github.lastReason).toBe("token-denied");
    expect(note()).toContain("backup.remote.reason.token-denied");
    expect(note()).toContain(DENIED);
    expect(note()).not.toContain("backup.remote.reason.token-missing");
    expect(host.querySelector('[data-testid="backup-token-clear-github"]')).not.toBeNull();
    expect((host.querySelector('[data-testid="backup-token-clear-github"]') as HTMLButtonElement).disabled).toBe(false);
    expect(host.querySelector('[data-testid="backup-card-github"]')?.textContent).toContain("backup.remote.tokenSet");
    expect(mock.getJson).not.toHaveBeenCalled();
    // Only the mount-time git probe ran; no backup git pipeline was started.
    expect(mock.probe).toHaveBeenCalledTimes(1);
  });

  it("checkOne shows the unlock-declined prompt and does not probe with a null token", async () => {
    await click("backup-check-github");

    expect(note()).toContain("backup.remote.reason.token-denied");
    expect(note()).not.toContain("backup.remote.reason.token-missing");
    expect(gitBackupSettings.get().remotes.github.hasToken).toBe(true);
    expect((host.querySelector('[data-testid="backup-token-clear-github"]') as HTMLButtonElement).disabled).toBe(false);
    expect(mock.getJson).not.toHaveBeenCalled();
    // Only the mount-time git probe ran; checkRemote was never entered.
    expect(mock.probe).toHaveBeenCalledTimes(1);
  });

  it("still reports token-missing and clears hasToken when no token is stored", async () => {
    mock.secretGet.mockResolvedValue(null);
    await click("backup-run-github");

    expect(gitBackupSettings.get().remotes.github.hasToken).toBe(false);
    expect(gitBackupSettings.get().remotes.github.lastReason).toBe("token-missing");
    expect(note()).toContain("backup.remote.reason.token-missing");
    expect(note()).not.toContain("backup.remote.reason.token-denied");
    expect((host.querySelector('[data-testid="backup-token-clear-github"]') as HTMLButtonElement).disabled).toBe(true);
  });
});
