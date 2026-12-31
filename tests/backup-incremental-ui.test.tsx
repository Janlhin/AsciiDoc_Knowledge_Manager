// @vitest-environment jsdom
/**
 * Issue #402 — Settings → Backup UI for the differential backup chain:
 * the `geode.backupIncremental` switch, the broken-chain warning after a
 * backup run, and multi-file restore that replays baseline + increments.
 */
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { BackupSettings } from "@core/backup";

const mocks = vi.hoisted(() => ({
  resolveBackupDir: vi.fn(),
  restorePickDir: vi.fn(),
  runBackup: vi.fn(),
  runEncryptedBackup: vi.fn(),
  confirmAction: vi.fn(async () => true),
  probe: vi.fn(async (_session: string, relPaths: string[]) => ({
    conflicts: [],
    conflictCount: 0,
    newCount: relPaths.length,
  })),
  confirm: vi.fn(async () => true),
  writeRestoredFile: vi.fn(async (_session: string, _relPath: string, _bytes: Uint8Array) =>
    "written" as const,
  ),
  finish: vi.fn(async () => ({ written: 0, skipped: 0 })),
}));

vi.doMock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.doMock("@app/AppContext", () => ({
  useApp: () => ({ vault: { getVaultPath: () => "/vault" } }),
}));
vi.doMock("@core/vault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/vault")>();
  return { ...actual, isTauri: () => false };
});
vi.doMock("@core/confirm", () => ({ confirmAction: mocks.confirmAction }));
vi.doMock("@core/backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/backup")>();
  return {
    ...actual,
    resolveBackupDir: mocks.resolveBackupDir,
    restorePickDir: mocks.restorePickDir,
    runBackup: mocks.runBackup,
    runEncryptedBackup: mocks.runEncryptedBackup,
    tauriBackupIO: () => ({}),
    tauriRestoreIO: () => ({
      probe: mocks.probe,
      confirm: mocks.confirm,
      writeRestoredFile: mocks.writeRestoredFile,
      finish: mocks.finish,
    }),
  };
});

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let backupSettings: {
  get: () => BackupSettings;
  set: (next: BackupSettings) => void;
};
let backupIncremental: { get: () => boolean; set: (next: boolean) => void };
let restoreFilePicks: File[][] = [];
let realClick: typeof HTMLInputElement.prototype.click;

function byTestId(id: string): HTMLElement {
  const el = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`missing element: ${id}`);
  return el;
}

async function click(id: string) {
  await act(async () => {
    byTestId(id).click();
    // Restore opens archives and replays the chain through several async
    // steps; give those timers room to finish before asserting.
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

async function makeZip(entries: Record<string, string>, name: string): Promise<File> {
  const zip = new JSZip();
  for (const [path, text] of Object.entries(entries)) zip.file(path, text);
  const bytes = await zip.generateAsync({ type: "uint8array" });
  return new File([bytes as BlobPart], name, { type: "application/zip" });
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  restoreFilePicks = [];
  mocks.finish.mockImplementation(async () => ({ written: mocks.writeRestoredFile.mock.calls.length, skipped: 0 }));
  const react = await import("react");
  act = react.act;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const backup = await import("@core/backup");
  backupSettings = backup.backupSettings;
  backupIncremental = backup.backupIncremental;
  backup.saveBackupIncremental(false);
  backupSettings.set({
    dir: "/backups",
    dirToken: "tok",
    keep: 5,
    lastAt: null,
    lastName: null,
    schedule: { enabled: false, frequency: "daily", weekday: 0, hour: 2, minute: 0 },
  });
  realClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function click(this: HTMLInputElement) {
    if (this.type !== "file") {
      realClick.call(this);
      return;
    }
    const picked = restoreFilePicks.shift() ?? [];
    Object.defineProperty(this, "files", { value: picked, configurable: true });
    this.dispatchEvent(new Event("change"));
  };
  const { BackupSection } = await import("@features/settings/BackupSection");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = (await import("react-dom/client")).createRoot(host);
  await act(async () => {
    root.render(react.createElement(BackupSection));
  });
});

afterEach(async () => {
  HTMLInputElement.prototype.click = realClick;
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("issue #402 — incremental backup settings UI", () => {
  it("renders the switch off by default and persists the toggle under geode.backupIncremental", async () => {
    const toggle = byTestId("settings-backup-incremental");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(backupIncremental.get()).toBe(false);

    await click("settings-backup-incremental");

    expect(byTestId("settings-backup-incremental").getAttribute("aria-checked")).toBe("true");
    expect(backupIncremental.get()).toBe(true);
    expect(localStorage.getItem("geode.backupIncremental")).toBe("true");
  });

  it("appends the broken-chain notice when a run falls back to a full baseline", async () => {
    mocks.resolveBackupDir.mockResolvedValue({ dir: "/backups", token: "tok" });
    mocks.runBackup.mockResolvedValue({
      ok: true,
      name: "adkm-backup-20261120-100000-abc.zip",
      documents: 3,
      configFiles: 1,
      pruned: [],
      diff: { added: [], modified: [], removed: [], unchanged: [] },
      incremental: false,
      warning: "chain-broken",
    });
    await click("backup-zip-run");
    const note = byTestId("backup-zip-note");
    expect(note.className).toContain("backup-note-warn");
    expect(note.textContent).toContain("Backed up to adkm-backup-20261120-100000-abc.zip (3 files)");
    expect(note.textContent).toContain("previous backup chain was incomplete");
  });
});

describe("issue #402 — chain restore UI", () => {
  it("replays baseline + increment selected together into one restore", async () => {
    const baseName = "adkm-backup-20261120-100000-aaaa.zip";
    const incName = "adkm-backup-20261121-100000-bbbb-inc.zip";
    const base = await makeZip({ "a.adoc": "A-v1", "b.md": "B-v1", ".obsidian/app.json": "{}" }, baseName);
    const inc = await makeZip(
      {
        "a.adoc": "A-v2",
        ".obsidian/app.json": "{}",
        "adkm-manifest.json": JSON.stringify({
          version: 1,
          baselineAt: 2,
          previous: baseName,
          files: {},
          kind: "incremental",
          baseline: baseName,
          deleted: ["b.md"],
        }),
      },
      incName,
    );
    restoreFilePicks.push([base, inc]);
    mocks.restorePickDir.mockResolvedValue({ dir: "/restore", token: "restore-token" });

    await click("settings-backup-restore-btn");

    expect(mocks.probe).toHaveBeenCalledWith("restore-token", [".obsidian/app.json", "a.adoc"]);
    expect(mocks.writeRestoredFile).toHaveBeenCalledTimes(2);
    const written = new Map(
      mocks.writeRestoredFile.mock.calls.map((call) => [call[1], new TextDecoder().decode(call[2] as Uint8Array)]),
    );
    expect(written.get("a.adoc")).toBe("A-v2");
    expect(written.has("b.md")).toBe(false);
    const status = host.querySelector('[role="status"]')?.textContent ?? "";
    expect(status).toContain("Restored 2 files to /restore");
    expect(status).not.toContain("incomplete");
  });

  it("warns and falls back to the selected archive when an incremental is restored without its baseline", async () => {
    const incName = "adkm-backup-20261121-100000-cccc-inc.zip";
    const inc = await makeZip(
      {
        "a.adoc": "A-v2",
        "adkm-manifest.json": JSON.stringify({
          version: 1,
          baselineAt: 2,
          previous: "adkm-backup-20261120-100000-aaaa.zip",
          files: {},
          kind: "incremental",
          baseline: "adkm-backup-20261120-100000-aaaa.zip",
          deleted: [],
        }),
      },
      incName,
    );
    restoreFilePicks.push([inc]);
    mocks.restorePickDir.mockResolvedValue({ dir: "/restore", token: "restore-token" });

    await click("settings-backup-restore-btn");

    expect(mocks.probe).toHaveBeenCalledWith("restore-token", ["a.adoc"]);
    const status = host.querySelector('[role="status"]')?.textContent ?? "";
    expect(status).toContain("Backup chain is incomplete (the full baseline archive is missing)");
    expect(status).toContain("Restored 1 files to /restore");
  });
});
