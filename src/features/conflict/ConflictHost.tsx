/**
 * A3: app-lifetime host for the conflict-resolution dialog.
 *
 * Subscribes once to `document:conflict`, keeps the open dialog state in local
 * React state, and renders the modal only when a conflict is blocked. Mounted
 * beside the other global overlays in App.tsx; cancelling leaves the dirty
 * buffer and the blocked conflict untouched.
 */
import { useEffect, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import type { ConflictAction } from "@core/documents";
import { ConflictModal } from "./ConflictModal";
import {
  dismissConflict,
  openConflict,
  runConflictAction,
  type ConflictDialogState,
} from "./conflictController";

export function ConflictHost() {
  const app = useApp();
  const [state, setState] = useState<ConflictDialogState | null>(null);

  const pending = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    return app.events.on("document:conflict", ({ path }) => {
      const outcome = app.documents.getConflict(path);
      if (outcome === null) return;
      setState((current) => openConflict(current, { path, outcome }));
    });
  }, [app]);

  const onAction = async (action: ConflictAction) => {
    if (state === null || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const next = await runConflictAction(app, state, action);
      setState(current => current?.path === state.path ? next : current);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (state === null) return null;
  return (
    <ConflictModal
      state={state}
      busy={busy}
      onAction={onAction}
      onCancel={() => { if (!pending.current) setState(dismissConflict()); }}
    />
  );
}
