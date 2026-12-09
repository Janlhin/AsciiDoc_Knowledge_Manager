/**
 * A3: conflict-resolution dialog controller (UI routing, no JSX here).
 *
 * The core `DocumentHandle` already owns the conflict state and the three
 * resolution actions; this module is the thin UI-side glue between the
 * `document:conflict` event and the dialog:
 *  - one open dialog per path (a repeat conflict on the same file must not
 *    stack another overlay);
 *  - dispatching an action routes into `documents.resolveConflict`, keeps the
 *    dialog open on failure so the error stays visible, and clears it on
 *    success;
 *  - cancelling / closing leaves the buffer dirty and the conflict blocked
 *    (no action is sent to the core).
 *
 * Pure functions take the current dialog state and return the next state, so
 * the routing can be unit-tested without rendering React.
 */
import type { GeodeApp } from "@app/AppContext";
import type { ConflictAction } from "@core/documents";
import type { WriteOutcome } from "@core/vault";

/** What the open dialog needs to render the conflict summary. */
export interface ConflictDialogState {
  /** Vault-relative path that hit the blocked conflict. */
  path: string;
  /** Structured conflict outcome from the checked write. */
  outcome: WriteOutcome;
  /** Visible failure message from the last dispatched action; null when clean. */
  error: string | null;
}

/** Human-readable on-disk summary for the dialog body (mtime / size). */
export interface ConflictSummary {
  /** Locale-formatted mtime label; undefined when the backend reported no stat. */
  mtimeLabel?: string;
  /** On-disk byte size; undefined when not reported. */
  size?: number;
}

/**
 * Event → dialog state. A second conflict on the SAME path while the dialog is
 * already open is ignored (no stacked overlay); a different path opens a fresh
 * dialog. Returns the resulting state.
 */
export function openConflict(
  current: ConflictDialogState | null,
  payload: { path: string; outcome: WriteOutcome },
): ConflictDialogState | null {
  if (current !== null && current.path === payload.path) return current;
  return { path: payload.path, outcome: payload.outcome, error: null };
}

/**
 * Build the on-disk baseline summary from the conflict outcome. `current`
 * holds the post-check disk stat the backend saw; a missing stat degrades to
 * an "unavailable" summary rather than a fake number.
 */
export function summarizeConflict(outcome: WriteOutcome): ConflictSummary {
  const current = outcome.current;
  if (!current) return {};
  return {
    mtimeLabel: new Date(current.mtimeMs).toLocaleString(),
    size: current.size,
  };
}

/**
 * Dispatch a resolution action to the core. Returns the next dialog state:
 *  - success → null when the core cleared the conflict (keep-mine /
 *    accept-disk);
 *  - save-copy writes a safety copy but leaves the original conflicted, so the
 *    dialog stays open and the user can still choose keep-mine / accept-disk;
 *  - no live conflict to resolve → null (nothing to block on);
 *  - failure → the SAME dialog kept open, with a visible error message; the
 *    buffer stays dirty and the blocked conflict is untouched.
 */
export async function runConflictAction(
  app: GeodeApp,
  state: ConflictDialogState,
  action: ConflictAction,
): Promise<ConflictDialogState | null> {
  try {
    const affected = await app.documents.resolveConflict(state.path, action);
    if (affected === null) return null;
    // save-copy intentionally leaves the original blocked; read the core's
    // own conflict flag rather than assuming every action clears it.
    const stillConflicted = app.documents.getConflict(state.path) !== null;
    return stillConflicted ? { ...state, error: null } : null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Never swallow a resolution failure: log for diagnostics AND keep the
    // dialog open with the error text visible to the user.
    console.error(`[conflict] failed to resolve ${state.path}:`, err);
    return { ...state, error: message };
  }
}

/**
 * Dismiss without resolving (cancel / overlay click / Escape). The core keeps
 * the buffer dirty and the conflict blocked; nothing is written.
 */
export function dismissConflict(): ConflictDialogState | null {
  return null;
}
