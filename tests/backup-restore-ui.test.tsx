// @vitest-environment jsdom
/**
 * Issue #401 — Settings → Backup → Restore becomes a selective restore:
 * pick an archive, see every entry labelled new / conflict / identical, tick
 * the files to restore, and decide each conflict only after seeing its diff
 * (binary conflicts get an overwrite confirmation, never a text diff).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import type { BackupSettings } from "@core/backup";

const mocks = vi.hoisted(() => ({
  restorePickDir: vi.fn(),
  confirmAction: vi.fn(),
  flushAll: vi.fn(async () => {}),
  probe: vi.fn(async () => ({ conflicts: [], conflictCount: 0, newCount: 0 })),
  confirm: vi.fn(async () => true),
  writeRestoredFile: vi.fn(),
  finish: vi.fn(),
  readExisting: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@app/AppContext", () => ({
  useApp: () => ({
    vault: { getVaultPath: () => "/vault" },
    documents: { flushAll: mocks.flushAll },
  }),
}));
vi.mock("@core/vault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/vault")>();
  return { ...actual, isTauri: () => false };
});
vi.mock("@core/confirm", () => ({ confirmAction: mocks.confirmAction }));
vi.mock("@core/backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/backup")>();
  return {
    ...actual,
    restorePickDir: mocks.restorePickDir,
    tauriRestoreIO: () => ({
      probe: mocks.probe,
      confirm: mocks.confirm,
      writeRestoredFile: mocks.writeRestoredFile,
      finish: mocks.finish,
      readExisting: mocks.readExisting,
    }),
  };
});

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let archiveBytes: Uint8Array;
let targetFiles: Map<string, Uint8Array>;
let writes: { path: string; overwrite: boolean; text: string }[];
let originalClick: typeof HTMLInputElement.prototype.click;

function byTestId(id: string): HTMLElement {
  const el = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`missing element: ${id}`);
  return el;
}

function maybeByTestId(id: string): HTMLElement | null {
  return host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

function rows(): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('[data-testid="restore-entry"]')];
}

function row(path: string): HTMLElement {
  const found = rows().find((el) => el.dataset.path === path);
  if (!found) throw new Error(`missing restore row: ${path}`);
  return found;
}

function checkbox(path: string): HTMLInputElement {
  const box = row(path).querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!box) throw new Error(`missing checkbox: ${path}`);
  return box;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor<T>(find: () => T | null, label: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = find();
    if (value !== null) return value;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await tick();
  });
}

async function openPlan(): Promise<void> {
  await click(byTestId("settings-backup-restore-btn"));
  await waitFor(() => maybeByTestId("restore-plan"), "restore plan");
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  writes = [];
  targetFiles = new Map<string, Uint8Array>([
    ["note/conflict.md", enc("old line\nsame line\n")],
    ["note/same.md", enc("identical body\n")],
    ["img/logo.png", new Uint8Array([9, 9, 9])],
  ]);

  const zip = new JSZip();
  zip.file("note/new.md", "fresh body\n");
  zip.file("note/conflict.md", "new line\nsame line\n");
  zip.file("note/same.md", "identical body\n");
  zip.file("img/logo.png", new Uint8Array([1, 1, 1]));
  archiveBytes = await zip.generateAsync({ type: "uint8array" });

  mocks.restorePickDir.mockResolvedValue({ token: "restore-token", dir: "C:/Restore" });
  mocks.confirmAction.mockResolvedValue(true);
  mocks.confirm.mockResolvedValue(true);
  mocks.readExisting.mockImplementation(async (_session: string, relPath: string, maxBytes: number) => {
    const bytes = targetFiles.get(relPath);
    if (bytes === undefined) return { exists: false, size: 0, bytes: null };
    return { exists: true, size: bytes.length, bytes: bytes.length <= maxBytes ? bytes : null };
  });
  mocks.writeRestoredFile.mockImplementation(
    async (_session: string, relPath: string, bytes: Uint8Array, overwrite?: boolean) => {
      targetFiles.set(relPath, bytes);
      const flag = overwrite === true;
      writes.push({ path: relPath, overwrite: flag, text: new TextDecoder().decode(bytes) });
      return flag ? "overwritten" : "written";
    },
  );
  mocks.finish.mockImplementation(async () => ({
    written: writes.filter((w) => !w.overwrite).length,
    skipped: 0,
    overwritten: writes.filter((w) => w.overwrite).length,
    undoDir: "C:/Restore/.adkm-restore-undo/restore-token",
  }));

  // The archive picker opens a transient <input type="file">; hand it a file.
  originalClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
    if (this.type !== "file") {
      originalClick.call(this);
      return;
    }
    Object.defineProperty(this, "files", {
      value: [{ arrayBuffer: async () => archiveBytes.buffer }],
      configurable: true,
    });
    this.dispatchEvent(new Event("change"));
  };

  const backup = await import("@core/backup");
  const settings: BackupSettings = {
    dir: "/backups",
    dirToken: "tok",
    keep: 5,
    lastAt: null,
    lastName: null,
    schedule: { enabled: false, frequency: "daily", weekday: 0, hour: 2, minute: 0 },
  };
  backup.backupSettings.set(settings);

  const { BackupSection } = await import("@features/settings/BackupSection");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<BackupSection />);
  });
});

afterEach(async () => {
  HTMLInputElement.prototype.click = originalClick;
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("selective restore with conflict preview (#401)", () => {
  it("labels every entry new / conflict / identical and preselects only new files", async () => {
    await openPlan();

    expect(rows().map((el) => [el.dataset.path, el.dataset.status])).toEqual([
      ["note/new.md", "new"],
      ["note/conflict.md", "conflict"],
      ["note/same.md", "same"],
      ["img/logo.png", "conflict"],
    ]);
    expect(byTestId("restore-plan-counts").textContent).toBe("1 new · 2 conflicts · 1 identical");
    expect(checkbox("note/new.md").checked).toBe(true);
    expect(checkbox("note/conflict.md").checked).toBe(false);
    expect(checkbox("note/same.md").checked).toBe(false);
    expect(checkbox("note/same.md").disabled).toBe(true);
    expect(checkbox("img/logo.png").checked).toBe(false);
    expect(row("note/new.md").querySelector('[data-testid="restore-entry-preview"]')).toBeNull();
    expect(row("note/conflict.md").querySelector('[data-testid="restore-entry-preview"]')).not.toBeNull();
    expect(mocks.writeRestoredFile).not.toHaveBeenCalled();
  });

  it("opens a text diff for a conflict and approves the overwrite only on explicit confirmation", async () => {
    await openPlan();

    await click(checkbox("note/conflict.md"));
    const diff = await waitFor(() => maybeByTestId("restore-diff"), "text diff");
    expect(diff.querySelector(".backup-restore-diff-removed")?.textContent).toContain("- old line");
    expect(diff.querySelector(".backup-restore-diff-added")?.textContent).toContain("+ new line");
    expect(diff.querySelectorAll(".backup-restore-diff-context")).toHaveLength(1);
    // Looking at the diff is not an overwrite decision yet.
    expect(checkbox("note/conflict.md").checked).toBe(false);

    // Keeping the existing file closes the preview without approving anything.
    await click(byTestId("restore-preview-keep"));
    expect(maybeByTestId("restore-preview")).toBeNull();
    expect(checkbox("note/conflict.md").checked).toBe(false);

    // Choosing overwrite approves exactly this entry.
    await click(checkbox("note/conflict.md"));
    await waitFor(() => maybeByTestId("restore-preview-overwrite"), "overwrite decision");
    await click(byTestId("restore-preview-overwrite"));
    expect(maybeByTestId("restore-preview")).toBeNull();
    expect(checkbox("note/conflict.md").checked).toBe(true);
    expect(byTestId("restore-plan-run").textContent).toContain("(2)");
  });

  it("binary conflicts get an overwrite confirmation instead of a text diff", async () => {
    await openPlan();

    const readsBefore = mocks.readExisting.mock.calls.length;
    await click(checkbox("img/logo.png"));
    await waitFor(() => maybeByTestId("restore-preview-binary"), "binary confirmation");
    expect(maybeByTestId("restore-diff")).toBeNull();
    // A binary conflict is never loaded for a text diff.
    expect(mocks.readExisting.mock.calls.length).toBe(readsBefore);

    await click(byTestId("restore-preview-overwrite"));
    expect(checkbox("img/logo.png").checked).toBe(true);
  });

  it("writes only the selected files, flushes editors first and reports the overwrite", async () => {
    await openPlan();

    // Approve the text conflict; the new file stays preselected. The identical
    // file has nothing to restore and is not selectable.
    await click(checkbox("note/conflict.md"));
    await waitFor(() => maybeByTestId("restore-preview-overwrite"), "overwrite decision");
    await click(byTestId("restore-preview-overwrite"));
    expect(checkbox("note/same.md").disabled).toBe(true);

    expect(byTestId("restore-plan-run").textContent).toContain("(2)");
    await click(byTestId("restore-plan-run"));
    await waitFor(
      () => (host.querySelector('[data-testid="backup-restore-notice"]')?.textContent ? "done" : null),
      "restore notice",
    );

    const confirmMsg = String(mocks.confirmAction.mock.calls[0]?.[0] ?? "");
    expect(confirmMsg).toContain("1 new file(s)");
    expect(confirmMsg).toContain("1 existing file(s)");
    expect(confirmMsg).toContain("C:/Restore");

    expect(mocks.flushAll).toHaveBeenCalledTimes(1);
    expect(mocks.flushAll.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.writeRestoredFile.mock.invocationCallOrder[0]!,
    );
    expect(mocks.confirm).toHaveBeenCalledWith("restore-token", 2, 1);
    expect(writes).toEqual([
      { path: "note/new.md", overwrite: false, text: "fresh body\n" },
      { path: "note/conflict.md", overwrite: true, text: "new line\nsame line\n" },
    ]);
    // Untouched entries were never written.
    expect([...(targetFiles.get("img/logo.png") ?? [])]).toEqual([9, 9, 9]);
    expect(new TextDecoder().decode(targetFiles.get("note/same.md"))).toBe("identical body\n");

    const notice = byTestId("backup-restore-notice").textContent ?? "";
    expect(notice).toContain("Restored 1 file(s), overwrote 1 file(s)");
    expect(notice).toContain("C:/Restore/.adkm-restore-undo/restore-token");
    expect(maybeByTestId("restore-plan")).toBeNull();
  });

  it("writes nothing when the user cancels the plan confirmation", async () => {
    await openPlan();
    mocks.confirmAction.mockResolvedValueOnce(false);

    await click(byTestId("restore-plan-run"));
    await waitFor(() => maybeByTestId("backup-restore-notice"), "cancel notice");

    expect(byTestId("backup-restore-notice").textContent).toBe("Restore cancelled");
    expect(mocks.writeRestoredFile).not.toHaveBeenCalled();
    expect(mocks.flushAll).not.toHaveBeenCalled();
    // The plan stays open so the selection can be adjusted.
    expect(maybeByTestId("restore-plan")).not.toBeNull();
  });

  it("writes nothing and drops the stale plan when the native gate declines", async () => {
    await openPlan();
    mocks.confirm.mockResolvedValueOnce(false);

    await click(byTestId("restore-plan-run"));
    await waitFor(() => maybeByTestId("backup-restore-notice"), "gate notice");

    expect(byTestId("backup-restore-notice").textContent).toBe("Restore cancelled");
    expect(mocks.writeRestoredFile).not.toHaveBeenCalled();
    // The backend releases a session whose native dialog was declined.
    expect(maybeByTestId("restore-plan")).toBeNull();
  });

  it("a plan with nothing selected cannot be run and can be cancelled", async () => {
    await openPlan();
    await click(checkbox("note/new.md"));

    expect((byTestId("restore-plan-run") as HTMLButtonElement).disabled).toBe(true);
    await click(byTestId("restore-plan-cancel"));
    expect(maybeByTestId("restore-plan")).toBeNull();
    expect(mocks.confirmAction).not.toHaveBeenCalled();
  });
});
