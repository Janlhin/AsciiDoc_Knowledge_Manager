/**
 * A6: include-expansion warning summary for the preview warning bar.
 *
 * `expandIncludes` already collects every non-fatal include problem as an
 * `IncludeWarning`; this module turns that list into the small, render-ready
 * shape the warning bar needs: a total count plus the first few reasons
 * classified into stable buckets (remote / out-of-jail / cycle / over-limit /
 * unresolved / read-failed) so the UI can localize labels instead of parsing
 * free-text Chinese messages.
 *
 * Pure functions, no DOM or I/O.
 */
import type { IncludeWarning } from "./includeExpand";

/** Stable reason bucket for one include warning. */
export type IncludeWarningReason =
  | "remote"
  | "escape"
  | "cycle"
  | "limit"
  | "missing"
  | "readFailed"
  | "other";

/** One render-ready warning entry (reason bucket + source line + raw message). */
export interface IncludeWarningEntry {
  reason: IncludeWarningReason;
  line: number;
  message: string;
}

/** Summary for the preview warning bar. */
export interface IncludeWarningSummary {
  /** Total include warnings (not capped by `maxItems`). */
  total: number;
  /** Up to `maxItems` entries, document order. */
  entries: IncludeWarningEntry[];
}

/**
 * Classify an expansion warning message into a stable reason bucket.
 * Matches the prefixes emitted by `includeExpand.ts`; an unmatched message
 * degrades to `other` rather than being dropped.
 */
export function classifyIncludeWarning(message: string): IncludeWarningReason {
  if (message.includes("远程")) return "remote";
  if (message.includes("越出仓库根")) return "escape";
  if (message.includes("环")) return "cycle";
  if (message.includes("上限")) return "limit";
  if (message.includes("无法解析")) return "missing";
  if (message.includes("读取失败")) return "readFailed";
  return "other";
}

/**
 * Summarize the warning list for the bar: full total count, first `maxItems`
 * (default 3) classified entries. An empty list yields a zero summary the
 * caller renders as nothing.
 */
export function summarizeIncludeWarnings(
  warnings: ReadonlyArray<IncludeWarning>,
  maxItems = 3,
): IncludeWarningSummary {
  const entries = warnings.slice(0, maxItems).map((w) => ({
    reason: classifyIncludeWarning(w.message),
    line: w.line,
    message: w.message,
  }));
  return { total: warnings.length, entries };
}
