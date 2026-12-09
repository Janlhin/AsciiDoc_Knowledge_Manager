/**
 * A3: app-lifetime host for the conflict-resolution dialog.
 *
 * Subscribes once to `document:conflict`, keeps the open dialog state in local
 * React state, and renders the modal only when a conflict is blocked. Mounted
 * beside the other global overlays in App.tsx; cancelling leaves the dirty
 * buffer and the blocked conflict untouched.
 */
import { useEffect, useState } from "react";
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

  useEffect(() => {
    return app.events.on("document:conflict", ({ path }) => {
      const outcome = app.documents.getConflict(path);
      if (outcome === null) return;
      setState((current) => openConflict(current, { path, outcome }));
    });
  }, [app]);

  const onAction = async (action: ConflictAction) => {
    if (state === null) return;
    setState(await runConflictAction(app, state, action));
  };

  if (state === null) return null;
  return (
    <ConflictModal
      state={state}
      onAction={onAction}
      onCancel={() => setState(dismissConflict())}
    />
  );
}
