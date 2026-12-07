import { Store } from "./store";

/**
 * Issue #71: global preference that mutes the "confirm before disabling an
 * official plugin" dialog. It deliberately does NOT gate failure detection:
 * PluginManager.getIssues() and the settings recovery banner stay active even
 * when this is on, so the user can still find and reset a broken plugin.
 */
const MUTE_KEY = "geode.plugins.warningsMuted.v1";

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

/** false (default) = warn before disabling a builtin plugin. */
export const pluginWarningsMuted = new Store<boolean>(readMuted());

export function setPluginWarningsMuted(muted: boolean): void {
  pluginWarningsMuted.set(muted);
  try {
    localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
  } catch {
    /* storage unavailable — preference stays session-local */
  }
}
