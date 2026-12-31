/**
 * Auto-update chain (R9) — wraps tauri-plugin-updater + tauri-plugin-process.
 * Dual-end like core/net.ts: desktop runs the real updater (minisign-verified
 * download + NSIS passive install + relaunch); the browser build is inert.
 *
 * Static imports of the plugin packages are allowed per the R9 contract —
 * their tree-shaken stubs are browser-safe — but every call is still guarded
 * by `updateSupported()`.
 */
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { isTauri } from "./vault";

export interface UpdateInfo {
  version: string;
  body: string;
}

export type UpdateProgress =
  | { kind: "started"; contentLength: number | null }
  | { kind: "progress"; downloaded: number; contentLength: number | null }
  | { kind: "finished" };

/** Semantic category for an updater failure — UI never renders raw plugin errors. */
export type UpdateErrorKind = "no-channel" | "network" | "security" | "unknown";

export interface UpdateErrorInfo {
  kind: UpdateErrorKind;
  retryable: boolean;
}

/** Injected at build time (vite.config.ts): true only for signed release builds. */
declare const __ADKM_RELEASE_BUILD__: boolean;

/** False by default for unsigned local builds, which ship no latest.json/.sig. */
export function isReleaseBuild(): boolean {
  return typeof __ADKM_RELEASE_BUILD__ !== "undefined" && __ADKM_RELEASE_BUILD__;
}

/**
 * Classify a raw updater/reqwest error into a user-facing category.
 * Unsigned local builds always report "no-channel": their endpoint has no
 * release manifest, so reqwest's English exception is never surfaced.
 */
export function classifyUpdateError(err: unknown, releaseBuild: boolean): UpdateErrorInfo {
  if (!releaseBuild) return { kind: "no-channel", retryable: false };
  const message = err instanceof Error ? err.message : String(err);
  // 404 / missing release asset / no published release → no update channel.
  if (/\b404\b|not found|no release|no update channel|release[^\n]*(missing|absent)/i.test(message)) {
    return { kind: "no-channel", retryable: false };
  }
  // Signature / manifest / checksum verification failures → security risk, never install.
  if (
    /signature|minisign|pubkey|public key|verif(?:y|ication)|checksum|tamper|manifest|failed to parse|decod(?:e|ing)/i
      .test(message)
  ) {
    return { kind: "security", retryable: false };
  }
  // Transport / TLS / HTTP status errors → retryable network failure.
  if (
    /error sending request|http status|\b[45]\d{2}\b|tls|certificate|dns|connect(?:ion)?|timeout|timed out|network|unreachable|proxy|socket|reqwest|hyper/i
      .test(message)
  ) {
    return { kind: "network", retryable: true };
  }
  return { kind: "unknown", retryable: true };
}

/** Thrown by checkForUpdate on unsigned local builds without touching the network. */
export class UpdateChannelUnavailableError extends Error {
  constructor() {
    super("update channel unavailable in this build");
    this.name = "UpdateChannelUnavailableError";
  }
}

/** The `Update` resource from the last successful check, held module-level
 *  between check and install. Cleared when a check reports "up to date". */
let pendingUpdate: Update | null = null;

/** Desktop only. Browser (`!isTauri()`): supported=false, check resolves null. */
export function updateSupported(): boolean {
  return isTauri();
}

/** null = up to date. Rejects on network/endpoint errors (caller shows the error). */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  if (!updateSupported()) return null;
  if (!isReleaseBuild()) throw new UpdateChannelUnavailableError();
  const update = await check();
  pendingUpdate = update;
  if (update === null) return null;
  return { version: update.version, body: update.body ?? "" };
}

/** Download + verify minisign signature + run NSIS passive install, then relaunch.
 *  The returned promise only settles on failure paths (relaunch exits the app). */
export async function downloadAndInstallUpdate(
  onProgress: (p: UpdateProgress) => void,
): Promise<void> {
  if (!updateSupported()) {
    throw new Error("downloadAndInstallUpdate: updates are not supported in the browser");
  }
  const update = pendingUpdate;
  if (update === null) {
    throw new Error(
      "downloadAndInstallUpdate: no pending update — call checkForUpdate() first " +
        "and only install after it resolved with an update",
    );
  }
  // Progress events deliver incremental chunk sizes; accumulate them here so
  // the UI receives running totals per the UpdateProgress contract.
  let contentLength: number | null = null;
  let downloaded = 0;
  await update.downloadAndInstall((event) => {
    switch (event.event) {
      case "Started":
        contentLength = event.data.contentLength ?? null;
        onProgress({ kind: "started", contentLength });
        break;
      case "Progress":
        downloaded += event.data.chunkLength;
        onProgress({ kind: "progress", downloaded, contentLength });
        break;
      case "Finished":
        onProgress({ kind: "finished" });
        break;
    }
  });
  await relaunch();
}
