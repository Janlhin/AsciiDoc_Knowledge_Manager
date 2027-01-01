/**
 * Gap reporter — warn-stubbed compat APIs warn ONCE per (scope, api) and are
 * collected so the loader can print a consolidated status report. A gap never
 * crashes a plugin; it is recorded honestly instead (docs/internal/OBSIDIAN-COMPAT.adoc).
 *
 * Issue #480: `drainGaps()` is destructive (the loader takes and clears the
 * per-load report), so the diagnostics panel reads a separate append-only ring
 * buffer (`obsidianGapLog` / `getGapLog()`) that is never consumed by readers.
 * Its capacity is the `adkm.compat.gapLogLimit` setting (default 200); the
 * newest entries win when the buffer wraps. The ring is per-load state and is
 * cleared together with warn-once/pending by `resetGaps()` at the start of the
 * next load — the loader's drain semantics are untouched.
 */
import { compatGapLogLimit } from "@core/compatGapLogLimit";
import { Store } from "@core/store";

export interface GapEntry {
  /** plugin id or shim area, e.g. "Vault" / "geode-compat-fixture" */
  scope: string;
  /** the obsidian API that is missing/degraded, e.g. "Plugin.registerView" */
  api: string;
  detail?: string;
}

const warnedKeys = new Set<string>();
const pending: GapEntry[] = [];

/** Append-only ring buffer snapshot for the diagnostics UI (read without consuming). */
export const obsidianGapLog = new Store<ReadonlyArray<GapEntry>>([]);

/* ---------------- ring buffer (append-only, bounded, non-consuming reads) ---------------- */

let ring: Array<GapEntry | undefined> = new Array<GapEntry | undefined>(compatGapLogLimit.get());
let ringHead = 0; // index of the oldest slot
let ringCount = 0;

function snapshotRing(): ReadonlyArray<GapEntry> {
  const out: GapEntry[] = [];
  for (let i = 0; i < ringCount; i += 1) {
    out.push(ring[(ringHead + i) % ring.length] as GapEntry);
  }
  return out;
}

/** Resize the ring to `capacity`, keeping the newest entries in order. */
function rebuildRing(capacity: number): void {
  const existing = snapshotRing();
  const kept = existing.length > capacity ? existing.slice(existing.length - capacity) : existing;
  ring = new Array<GapEntry | undefined>(capacity);
  for (let i = 0; i < kept.length; i += 1) ring[i] = kept[i];
  ringHead = 0;
  ringCount = kept.length;
  obsidianGapLog.set(kept);
}

function appendToRing(entry: GapEntry): void {
  const capacity = compatGapLogLimit.get();
  if (ring.length !== capacity) rebuildRing(capacity);
  if (ringCount < ring.length) {
    ring[(ringHead + ringCount) % ring.length] = entry;
    ringCount += 1;
  } else {
    ring[ringHead] = entry;
    ringHead = (ringHead + 1) % ring.length;
  }
  obsidianGapLog.set(snapshotRing());
}

// Shrinking/growing the capacity via settings trims/grows the live ring.
compatGapLogLimit.subscribe(() => {
  rebuildRing(compatGapLogLimit.get());
});

/** Read the gap log without consuming it (newest entries within the ring capacity). */
export function getGapLog(): ReadonlyArray<GapEntry> {
  return obsidianGapLog.get();
}

export function reportGap(scope: string, api: string, detail?: string): void {
  const key = `${scope}|${api}`;
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(
    `[obsidian-compat] ${scope}: "${api}" is not implemented in ADKM${detail ? ` — ${detail}` : ""}`,
  );
  const entry: GapEntry = { scope, api, detail };
  pending.push(entry);
  appendToRing(entry);
}

/** Take (and clear) the gaps recorded since the last drain — loader report. */
export function drainGaps(): GapEntry[] {
  return pending.splice(0);
}

/**
 * Reset ALL gap state (warn-once keys + pending entries + diagnostics ring).
 * Called by the loader at the start of every run so warn-once and the
 * consolidated report are both per-load, and runtime gaps hit between loads are
 * not misattributed to the next load.
 */
export function resetGaps(): void {
  warnedKeys.clear();
  pending.length = 0;
  ring = new Array<GapEntry | undefined>(compatGapLogLimit.get());
  ringHead = 0;
  ringCount = 0;
  obsidianGapLog.set([]);
}
