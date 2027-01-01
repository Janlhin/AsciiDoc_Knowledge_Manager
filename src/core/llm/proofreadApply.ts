/**
 * Issue #478 — apply AI proofread findings, one at a time.
 *
 * The model only proposes; this module decides. A finding is applied only when
 *  1. its structured `original`/`replacement` pair was verified at parse time,
 *  2. the LIVE document still matches the reviewed excerpt (re-validated here,
 *     offsets are re-located by line + `original` so earlier applies cannot
 *     shift a later one onto the wrong text),
 *  3. a pre-apply snapshot has been recorded (forced — a rollback point must
 *     never be skipped by the snapshot throttle),
 *  4. the single `from..to` splice reaches the disk through the shared
 *     DocumentManager handle. If anything fails, the pre-apply content is put
 *     back in the buffer and flushed — automatic rollback.
 *
 * Data-safety discipline: this module never calls a vault write API itself —
 * DocumentManager (`applyExternalEdits` + `flush`) owns every write, so the
 * editor buffer, dirty flag, undo history and checked-save baseline all stay
 * coherent. The snapshot recorded before applying is what the user can restore
 * later from File recovery.
 */
import { recordSnapshot } from "../backup/snapshots";
import type { DocumentHandle, DocumentManager } from "../documents";
import type { Vault } from "../vault";
import {
  excerptOfLine,
  proofreadLineSpan,
  type ProofreadEditBlock,
  type ProofreadIssue,
} from "./proofread";

/** Why a finding cannot be applied against the current document. */
export type ProofreadApplyReason =
  | ProofreadEditBlock
  | "content-changed"
  | "overlap"
  | "snapshot-failed";

export interface PlannedProofreadEdit {
  /** 0-based start of the span to replace. */
  from: number;
  /** 0-based exclusive end of the span to replace. */
  to: number;
  /** Replacement text written over `from..to`. */
  insert: string;
}

export type ProofreadPlanResult =
  | { ok: true; edit: PlannedProofreadEdit }
  | { ok: false; reason: ProofreadApplyReason };

export type ProofreadIssueOutcome =
  | { status: "applied" }
  | { status: "rejected"; reason: ProofreadApplyReason }
  | { status: "rolled-back"; error: string };

export interface ProofreadApplyResult {
  status: "applied" | "partial" | "rejected" | "rolled-back";
  /** One entry per input issue, same order. */
  outcomes: ProofreadIssueOutcome[];
  /** Timestamp of the pre-apply snapshot (the manual rollback point), if taken. */
  snapshotTs?: number;
}

export interface ProofreadApplyDeps {
  vault: Vault;
  documents: DocumentManager;
  /** Clock for the snapshot timestamp (tests inject a fixed value). */
  now?: () => number;
}

export interface ProofreadDiffPreview {
  line: number;
  /** The current line in the note (or the reviewed excerpt when no live text is available). */
  oldLine: string;
  /** The line after the replacement; null when the finding cannot be applied. */
  newLine: string | null;
  /** Why the finding cannot be applied (absent when `newLine` is present). */
  reason?: ProofreadApplyReason;
}

/**
 * Re-validate a finding against the live note and plan its single splice.
 * Pure — the apply orchestrator and the diff preview share this one rule.
 */
export function planProofreadEdit(content: string, issue: ProofreadIssue): ProofreadPlanResult {
  const edit = issue.edit;
  if (edit === undefined) return { ok: false, reason: issue.editBlocked ?? "no-edit" };
  if (/[\r\n]/.test(edit.original) || /[\r\n]/.test(edit.replacement)) {
    return { ok: false, reason: "multiline" };
  }
  if (edit.original === edit.replacement) return { ok: false, reason: "identical" };

  const span = proofreadLineSpan(content, issue.line);
  if (span === null) return { ok: false, reason: "content-changed" };
  // The excerpt must still be the note's own line — a changed line is refused,
  // never patched blindly.
  if (excerptOfLine(span.text) !== issue.excerpt) {
    return { ok: false, reason: "content-changed" };
  }
  // Prefer the reviewed offset; fall back to the line's text so an earlier
  // apply (or any offset shift) on another line cannot misplace this splice.
  const rel = issue.from - span.start;
  let at = -1;
  if (rel >= 0 && span.text.slice(rel, rel + edit.original.length) === edit.original) {
    at = rel;
  } else {
    at = span.text.indexOf(edit.original);
  }
  if (at < 0) return { ok: false, reason: "content-changed" };

  const from = span.start + at;
  return { ok: true, edit: { from, to: from + edit.original.length, insert: edit.replacement } };
}

/** Line-level diff for the confirmation UI (old line vs the replaced line). */
export function previewProofreadIssue(
  content: string | null,
  issue: ProofreadIssue,
): ProofreadDiffPreview {
  if (content !== null) {
    const span = proofreadLineSpan(content, issue.line);
    const oldLine = span !== null ? span.text : issue.excerpt;
    const plan = planProofreadEdit(content, issue);
    if (span !== null && plan.ok && plan.edit.from >= span.start && plan.edit.to <= span.end) {
      const relFrom = plan.edit.from - span.start;
      const relTo = plan.edit.to - span.start;
      return {
        line: issue.line,
        oldLine,
        newLine: oldLine.slice(0, relFrom) + plan.edit.insert + oldLine.slice(relTo),
      };
    }
    return {
      line: issue.line,
      oldLine,
      newLine: null,
      reason: plan.ok ? "content-changed" : plan.reason,
    };
  }
  // No live content at hand: preview from the excerpt recorded at parse time.
  const edit = issue.edit;
  if (edit === undefined) {
    return {
      line: issue.line,
      oldLine: issue.excerpt,
      newLine: null,
      reason: issue.editBlocked ?? "no-edit",
    };
  }
  const at = issue.excerpt.indexOf(edit.original);
  if (at < 0) {
    return { line: issue.line, oldLine: issue.excerpt, newLine: null, reason: "content-changed" };
  }
  return {
    line: issue.line,
    oldLine: issue.excerpt,
    newLine:
      issue.excerpt.slice(0, at) + edit.replacement + issue.excerpt.slice(at + edit.original.length),
  };
}

/** Put the pre-apply content back in the buffer and flush it to disk (best effort). */
async function restorePreApply(handle: DocumentHandle, content: string): Promise<void> {
  try {
    const current = handle.getText();
    if (current !== content) {
      handle.applyExternalEdits([{ from: 0, to: current.length, insert: content }]);
    }
    await handle.flush();
  } catch {
    // Best effort: the buffer already holds the pre-apply text; the regular
    // save path (and the pre-apply snapshot) still cover the remaining risk.
  }
}

/**
 * Apply the given findings to `path`. Every finding is validated on its own;
 * rejected ones never block accepted ones. All accepted edits are composed into
 * ONE DocumentManager transaction + write (single snapshot before it); if that
 * write fails, everything is rolled back to the pre-apply content.
 */
export async function applyProofreadIssues(
  deps: ProofreadApplyDeps,
  path: string,
  issues: readonly ProofreadIssue[],
): Promise<ProofreadApplyResult> {
  const outcomes: ProofreadIssueOutcome[] = issues.map(() => ({
    status: "rejected",
    reason: "no-edit",
  }));
  if (issues.length === 0) return { status: "rejected", outcomes };

  const existing = deps.documents.get(path);
  let handle: DocumentHandle;
  try {
    handle = existing ?? (await deps.documents.acquire(path));
  } catch {
    return {
      status: "rejected",
      outcomes: issues.map(() => ({ status: "rejected", reason: "content-changed" })),
    };
  }
  const acquired = existing === null;

  try {
    const content = handle.getText();

    // ① validate each finding against the live text
    const candidates: Array<{ index: number; edit: PlannedProofreadEdit }> = [];
    for (let i = 0; i < issues.length; i++) {
      const plan = planProofreadEdit(content, issues[i]);
      if (plan.ok) candidates.push({ index: i, edit: plan.edit });
      else outcomes[i] = { status: "rejected", reason: plan.reason };
    }

    // ② drop overlapping proposals (ascending, keep the earlier span)
    candidates.sort((a, b) => a.edit.from - b.edit.from || a.edit.to - b.edit.to);
    const accepted: Array<{ index: number; edit: PlannedProofreadEdit }> = [];
    let cursor = -1;
    for (const c of candidates) {
      if (c.edit.from < cursor) {
        outcomes[c.index] = { status: "rejected", reason: "overlap" };
        continue;
      }
      accepted.push(c);
      cursor = c.edit.to;
    }
    if (accepted.length === 0) return { status: "rejected", outcomes };

    // ③ snapshot BEFORE any mutation; fail closed when the rollback point is missing
    const now = deps.now ?? Date.now;
    const ts = now();
    try {
      await recordSnapshot(deps.vault, path, content, ts, true);
    } catch {
      for (const a of accepted) {
        outcomes[a.index] = { status: "rejected", reason: "snapshot-failed" };
      }
      return { status: "rejected", outcomes };
    }

    // ④ single splice per edit, composed into one transaction + one persisted write
    try {
      handle.applyExternalEdits(accepted.map((a) => a.edit));
      await handle.flush();
      // DocumentHandle.flush() swallows write errors (it re-marks the buffer
      // dirty); a still-dirty or conflicted handle means the write did not land.
      if (handle.dirty) {
        throw new Error(handle.isConflicted() ? "save conflict — the file changed on disk" : "write failed");
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // ⑤ auto rollback to the pre-apply content
      await restorePreApply(handle, content);
      for (const a of accepted) outcomes[a.index] = { status: "rolled-back", error };
      return { status: "rolled-back", outcomes, snapshotTs: ts };
    }

    for (const a of accepted) outcomes[a.index] = { status: "applied" };
    return {
      status: accepted.length === issues.length ? "applied" : "partial",
      outcomes,
      snapshotTs: ts,
    };
  } finally {
    if (acquired) handle.release();
  }
}
