import { Store } from "./store";

/**
 * A10: safe mode — when on, NO external / Obsidian community plugin is loaded.
 * Built-in plugins are unaffected. The flag is persisted to localStorage and
 * honored at vault-open / plugin-reload time; a running session applies it on
 * the next reload (or app restart).
 *
 * This is a coarse kill-switch, NOT a permission sandbox: it does not
 * constrain what an already-loaded plugin can do. Permission enforcement,
 * Worker RPC and capability proxies remain future design work.
 */
const SAFE_MODE_KEY = "geode.plugins.safeMode.v1";

function readSafeMode(): boolean {
  try {
    return localStorage.getItem(SAFE_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

/** false (default) = community plugins may load; true = all community plugins blocked. */
export const pluginSafeMode = new Store<boolean>(readSafeMode());

export function setPluginSafeMode(on: boolean): void {
  pluginSafeMode.set(on);
  try {
    localStorage.setItem(SAFE_MODE_KEY, on ? "1" : "0");
  } catch {
    /* storage unavailable — preference stays session-local */
  }
}
