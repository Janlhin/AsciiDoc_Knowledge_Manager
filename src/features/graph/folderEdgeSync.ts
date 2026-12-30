/**
 * Issue #299: keep folder-mode reference edges populated and fresh.
 *
 * Folder mode derives every visible edge from `workspace.referenceReport`, which
 * starts as `null` and was previously only written when the user explicitly ran
 * "Check references" — so a fresh vault showed zero strokes. This hook:
 *
 *  - auto-runs `runReferenceCheck` on entering folder mode with no report,
 *    reusing its `inFlight` / `referenceReportRunning` single-flight guard;
 *  - re-runs (debounced) when `app.metadata.revision` advances past the revision
 *    the published report was computed against;
 *  - reports `computing` / `degraded` for a lightweight non-blocking UI hint;
 *  - never calls setState after unmount, and cancels pending debounce timers.
 *
 * Triggering lives in `features/graph` (not `core/**`), respecting the import
 * boundary guard; `runReferenceCheck` itself stays a pure core runner.
 */
import { useEffect, useRef, useState } from "react";
import {
  referenceReportRevision,
  referenceReportRunning,
  runReferenceCheck,
  type ReferenceCheckDeps,
} from "@core/referenceReportRunner";
import type { ReferenceReport } from "@core/referenceReport";
import { useStore } from "@core/store";
import type { GraphPrefs } from "./graphPrefs";

/** Debounce for index-revision-driven refreshes (ms). */
export const FOLDER_EDGE_REFRESH_DEBOUNCE_MS = 300;

export interface FolderEdgeSyncState {
  /** An automatic reference check is in flight; fallback edges are still drawn. */
  computing: boolean;
  /** The automatic check failed; only neutral metadata-graph fallback edges are shown. */
  degraded: boolean;
}

export function useFolderEdgeSync(
  app: ReferenceCheckDeps,
  mode: GraphPrefs["mode"],
  rev: number,
  report: ReferenceReport | null,
): FolderEdgeSyncState {
  const running = useStore(referenceReportRunning);
  const reportRev = useStore(referenceReportRevision);
  const [computing, setComputing] = useState(false);
  const [degraded, setDegraded] = useState(false);
  const mountedRef = useRef(true);
  /** Last index revision we asked to scan (prevents retry loops after a failure). */
  const askedRevRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (mode !== "folder") {
      askedRevRef.current = null;
      if (mountedRef.current) setComputing(false);
      return;
    }
    // A scan is already running (auto or from the reference-check panel): join
    // it via the runner's inFlight guard instead of starting a second one.
    if (running) {
      if (mountedRef.current) setComputing(true);
      return;
    }
    const missing = report === null;
    const stale = report !== null && reportRev >= 0 && reportRev !== rev;
    if ((!missing && !stale) || askedRevRef.current === rev) {
      if (mountedRef.current) {
        setComputing(false);
        if (report !== null) setDegraded(false);
      }
      return;
    }
    // Do not block the first folder-mode frame: the fallback edges render now,
    // the scan runs asynchronously and the Store subscription rebuilds on arrival.
    const delay = missing ? 0 : FOLDER_EDGE_REFRESH_DEBOUNCE_MS;
    const timer = window.setTimeout(() => {
      if (!mountedRef.current) return;
      askedRevRef.current = rev;
      setComputing(true);
      void runReferenceCheck(app).then(
        () => {
          if (mountedRef.current) {
            setComputing(false);
            setDegraded(false);
          }
        },
        () => {
          if (mountedRef.current) {
            setComputing(false);
            setDegraded(true);
          }
        },
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [app, mode, rev, reportRev, report, running]);

  return { computing, degraded };
}
