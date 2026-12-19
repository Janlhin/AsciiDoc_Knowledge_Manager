// @vitest-environment jsdom
/**
 * A3: conflict-resolution dialog routing (UI side).
 *
 * The core state machine is covered by `save-conflict.test.ts`; this suite
 * pins the UI controller instead:
 *  - event → dialog opens; a repeat conflict on the SAME path does not stack;
 *  - a different path opens a fresh dialog;
 *  - dispatching an action routes into `documents.resolveConflict`, clears the
 *    dialog on success, and keeps it open with a visible error on failure;
 *  - dismiss leaves the conflict untouched (no manager call).
 */
import { describe, expect, it, vi } from "vitest";
import type { ConflictAction } from "@core/documents";
import type { WriteOutcome } from "@core/vault";
import {
  dismissConflict,
  openConflict,
  runConflictAction,
  summarizeConflict,
  type ConflictDialogState,
} from "@features/conflict/conflictController";

const OUTCOME: WriteOutcome = {
  status: "conflict",
  current: { mtimeMs: 1700000000000, size: 9 },
};

function makeApp(overrides: {
  resolveConflict?: (path: string, action: ConflictAction) => Promise<string | null>;
  getConflict?: () => object | null;
}) {
  const resolveConflict = vi.fn(overrides.resolveConflict ?? (async () => "note.md"));
  const getConflict = vi.fn(overrides.getConflict ?? (() => null));
  return {
    documents: { resolveConflict, getConflict },
  } as unknown as Parameters<typeof runConflictAction>[0];
}

describe("A3 conflict dialog routing", () => {
  it("opens from the first conflict and ignores a repeat on the same path", () => {
    const first = openConflict(null, { path: "note.md", outcome: OUTCOME });
    expect(first).toEqual({ path: "note.md", outcome: OUTCOME, error: null });

    const again = openConflict(first, { path: "note.md", outcome: OUTCOME });
    expect(again).toBe(first);
  });

  it("opens a fresh dialog for a different conflict path", () => {
    const first = openConflict(null, { path: "a.md", outcome: OUTCOME });
    const second = openConflict(first, { path: "b.md", outcome: OUTCOME });
    expect(second?.path).toBe("b.md");
    expect(second).not.toBe(first);
  });

  it("summarizes the on-disk stat, degrading cleanly when stat is missing", () => {
    const withStat = summarizeConflict(OUTCOME);
    expect(withStat.size).toBe(9);
    expect(typeof withStat.mtimeLabel).toBe("string");
    expect(withStat.mtimeLabel).not.toBe("");

    expect(summarizeConflict({ status: "conflict" })).toEqual({});
  });

  it("routes keep-mine / accept-disk to the manager and closes on success", async () => {
    for (const action of ["keep-mine", "accept-disk"] as ConflictAction[]) {
      const app = makeApp({});
      const state: ConflictDialogState = { path: "note.md", outcome: OUTCOME, error: null };
      const next = await runConflictAction(app, state, action);
      expect(app.documents.resolveConflict).toHaveBeenCalledWith("note.md", action);
      expect(next).toBeNull();
    }
  });

  it("keeps the dialog open after save-copy because the original stays conflicted", async () => {
    const app = makeApp({
      getConflict: () => ({ status: "conflict" }),
    });
    const state: ConflictDialogState = { path: "note.md", outcome: OUTCOME, error: null };

    const next = await runConflictAction(app, state, "save-copy");

    expect(app.documents.resolveConflict).toHaveBeenCalledWith("note.md", "save-copy");
    expect(next).not.toBeNull();
    expect(next?.path).toBe("note.md");
    expect(next?.error).toBeNull();
  });

  it("keeps the dialog open and surfaces the error when resolution fails", async () => {
    const app = makeApp({
      resolveConflict: async () => {
        throw new Error("disk read failed");
      },
    });
    const state: ConflictDialogState = { path: "note.md", outcome: OUTCOME, error: null };

    const next = await runConflictAction(app, state, "accept-disk");

    expect(next).not.toBeNull();
    expect(next?.error).toBe("disk read failed");
    expect(next?.path).toBe("note.md");
  });

  it("dismiss clears the dialog without touching the manager", () => {
    expect(dismissConflict()).toBeNull();
  });
});
