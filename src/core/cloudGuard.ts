import { Store } from "./store";
import { isTauri } from "./vault";
import type { EventBus } from "./events";

/** Backend probe report (serde camelCase). Only `flagged` drives the UI. */
export interface CloudStatus {
  flagged: boolean;
  offline: boolean;
  recallOnDataAccess: boolean;
  recallOnOpen: boolean;
  reparsePoint: boolean;
  scanned: number;
}

/** Pure verdict: a report counts as a cloud-drive placeholder warning only
 *  when the backend actually flagged a marker. Null/undefined/clean → no
 *  banner. Kept side-effect free so it is unit-testable without IPC. */
export function isCloudPlaceholder(report: CloudStatus | null | undefined): boolean {
  return report?.flagged === true;
}

export const cloudWarning = new Store<{ visible: boolean }>({ visible: false });

/** Hide the banner for this session; the next vault reload re-probes. */
export function dismissCloudWarning(): void {
  cloudWarning.set({ visible: false });
}

/** Probe the open vault through the backend. Failures and non-Tauri hosts
 *  stay silent: no banner, no log noise. */
export async function refreshCloudStatus(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const report = await invoke<CloudStatus | null>("vault_cloud_status");
    cloudWarning.set({ visible: isCloudPlaceholder(report) });
  } catch {
    // Unknown / unavailable probe: leave the vault unwarned.
  }
}

/** Re-probe whenever a vault (re)loads; probe once on boot as well. */
export function initCloudGuard(events: EventBus): Promise<void> {
  events.on("vault:changed", ({ reason }) => {
    if (reason === "load") void refreshCloudStatus();
  });
  return refreshCloudStatus();
}
