/**
 * API-key storage. Desktop: OS credential store via the Rust `secret_*`
 * commands (Windows Credential Manager / macOS Keychain). Browser dev server:
 * localStorage, clearly a degraded fallback — never used in a packaged build.
 *
 * The credential store cannot be enumerated portably, so the *names* of the
 * secrets we created are indexed locally. Values are never indexed.
 */
import { Store } from "../store";
import { isTauri } from "../vault";

const BROWSER_PREFIX = "adkm.llm.secret.";
const INDEX_KEY = "adkm.llm.secretIndex";

/** Issue #405 (settings batch 2): idle minutes before the credential store
 *  relocks (was hard-coded as 15 in `src-tauri/src/commands/secret.rs`).
 *  Bounds 1–120 whole minutes; default 15 keeps the existing behaviour. Passing
 *  the timeout to the backend is tracked by the keychain feature issue. */
export const SECRET_IDLE_TIMEOUT_MINUTES_MIN = 1;
export const SECRET_IDLE_TIMEOUT_MINUTES_MAX = 120;
export const SECRET_IDLE_TIMEOUT_MINUTES_DEFAULT = 15;
const SECRET_IDLE_TIMEOUT_KEY = "geode.secretIdleTimeoutMinutes";

export function clampSecretIdleTimeoutMinutes(value: number): number {
  if (!Number.isFinite(value)) return SECRET_IDLE_TIMEOUT_MINUTES_DEFAULT;
  return Math.min(
    SECRET_IDLE_TIMEOUT_MINUTES_MAX,
    Math.max(SECRET_IDLE_TIMEOUT_MINUTES_MIN, Math.round(value)),
  );
}

function readSecretIdleTimeoutMinutes(): number {
  try {
    const raw = localStorage.getItem(SECRET_IDLE_TIMEOUT_KEY);
    return raw === null
      ? SECRET_IDLE_TIMEOUT_MINUTES_DEFAULT
      : clampSecretIdleTimeoutMinutes(Number(raw));
  } catch {
    return SECRET_IDLE_TIMEOUT_MINUTES_DEFAULT;
  }
}

export const secretIdleTimeoutMinutes = new Store<number>(readSecretIdleTimeoutMinutes());

export function setSecretIdleTimeoutMinutes(minutes: number): void {
  const next = clampSecretIdleTimeoutMinutes(minutes);
  secretIdleTimeoutMinutes.set(next);
  try {
    localStorage.setItem(SECRET_IDLE_TIMEOUT_KEY, String(next));
  } catch {
    /* storage unavailable — session-only */
  }
}

function readIndex(): string[] {
  try {
    const raw = localStorage.getItem(INDEX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function writeIndex(names: string[]): void {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(names));
  } catch {
    /* ignore */
  }
}

/** Names of secrets this app has stored (for Settings → Keychain). */
export function listSecretNames(): string[] {
  return readIndex();
}

function rememberName(name: string): void {
  const names = readIndex();
  if (!names.includes(name)) writeIndex([...names, name].sort());
}

function forgetName(name: string): void {
  writeIndex(readIndex().filter((n) => n !== name));
}

/** True when keys are persisted in the OS credential store (desktop only). */
export function usesOsCredentialStore(): boolean {
  return isTauri();
}

export async function secretSet(name: string, value: string): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    await withSecretAccess(() => invoke("secret_set", { name, value }));
    rememberName(name);
    return;
  }
  localStorage.setItem(BROWSER_PREFIX + name, value);
  rememberName(name);
}

/**
 * #39: a script in the renderer cannot be trusted to gate itself, so the
 * Rust side requires a native dialog approval before any credential read.
 * The backend state is queried on every access — an idle or window-close
 * relock must trigger a fresh `secret_unlock`, never reuse a cached flag.
 */
async function ensureSecretAccess(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  if (await invoke<boolean>("secret_is_unlocked")) return;
  const ok = await invoke<boolean>("secret_unlock");
  if (!ok) throw new Error("Access to stored API keys was not approved");
}

/** Only the backend's own gate error, never a keyring/provider error mentioning "locked". */
function isLockedError(err: unknown): boolean {
  return (
    err instanceof Error &&
    /^secret_(get|set|delete): access is locked\b/.test(err.message)
  );
}

/** Handle a relock that happens between the gate check and the command itself. */
async function withSecretAccess<T>(run: () => Promise<T>): Promise<T> {
  await ensureSecretAccess();
  try {
    return await run();
  } catch (err) {
    if (!isLockedError(err)) throw err;
    await ensureSecretAccess();
    return run();
  }
}

/** Returns null when no value is stored (not an error). */
export async function secretGet(name: string): Promise<string | null> {
  if (name === "") return null;
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return withSecretAccess(() => invoke<string | null>("secret_get", { name }));
  }
  return localStorage.getItem(BROWSER_PREFIX + name);
}

export async function secretDelete(name: string): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    await withSecretAccess(() => invoke("secret_delete", { name }));
    forgetName(name);
    return;
  }
  localStorage.removeItem(BROWSER_PREFIX + name);
  forgetName(name);
}

/** Whether a value exists for `name` (does not return the value itself). */
export async function secretExists(name: string): Promise<boolean> {
  if (name === "") return false;
  try {
    return (await secretGet(name)) !== null;
  } catch {
    return false;
  }
}
