/**
 * Named workspace layouts (R45) — Obsidian-compatible
 * `.obsidian/workspaces.json` store.
 *
 * Persists to `<vault>/.obsidian/workspaces.json` — the SAME file Obsidian's
 * core Workspaces plugin reads/writes. Layouts are stored opaquely (`name` →
 * arbitrary JSON) so a Geode-captured layout round-trips, and any Obsidian
 * `workspaces` entry (or sibling top-level keys like `active`) is preserved
 * untouched. Data-safety mirrors `core/bookmarks.ts` to the letter: a single
 * serialized read-modify-write queue, a `vault.isOpen` guard, an adapter-
 * identity race guard around the vault switch, preserve unknown keys, and
 * abort on malformed JSON rather than overwrite Obsidian's data.
 *
 * Contract frozen in docs/internal/ARCHITECTURE.adoc "Round 45 additions".
 */
import { Store } from "./store";
import type { Vault } from "./vault";

// `readConfig`/`writeConfig` already resolve relative to `<vault>/.obsidian/`
// (see VaultAdapter contract + bookmarks.ts using "bookmarks.json"). The path
// here must therefore be bare — a literal ".obsidian/workspaces.json" would
// target the wrong file `<vault>/.obsidian/.obsidian/workspaces.json`.
export const WORKSPACES_CONFIG = "workspaces.json";

/** name → opaque layout. Preserves Obsidian's original entries verbatim. */
export const workspacesStore = new Store<Record<string, unknown>>({});

/** Every mutation (init + each persist RMW) is serialized on one module
 *  promise chain (bookmarks.ts precedent) so writes never interleave and a
 *  re-init can never race a running write. */
let wsChain: Promise<void> = Promise.resolve();

function enqueue<T>(task: () => Promise<T> | T): Promise<T> {
  // wrap so any failure (malformed-file refusal / writeConfig reject) leaves a
  // diagnostic — else `void save/deleteWorkspaceLayout(...)` callers swallow it
  // and the store silently diverges from disk (R45 review; bookmarks parity).
  const guarded = async (): Promise<T> => {
    try {
      return await task();
    } catch (err) {
      console.warn(`[workspaces] ${WORKSPACES_CONFIG} operation failed`, err);
      throw err;
    }
  };
  const run = wsChain.then(guarded, guarded);
  wsChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run as Promise<T>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Load `.obsidian/workspaces.json` into the in-memory store. A missing file is
 *  normal (no saved layouts yet); malformed JSON or a non-object shape resets to
 *  empty in memory but never writes anything. */
export function initWorkspaces(vault: Vault): Promise<void> {
  return enqueue(async () => {
    if (!vault.isOpen) {
      workspacesStore.set({});
      return;
    }
    let raw: string | null = null;
    try {
      raw = await vault.adapter.readConfig(WORKSPACES_CONFIG);
    } catch (err) {
      console.warn(`[workspaces] failed to read ${WORKSPACES_CONFIG}`, err);
      workspacesStore.set({});
      return;
    }
    if (raw === null) {
      workspacesStore.set({});
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.warn(`[workspaces] ${WORKSPACES_CONFIG} is not valid JSON`, err);
      workspacesStore.set({});
      return;
    }
    const ws =
      isPlainObject(parsed) && isPlainObject(parsed.workspaces)
        ? parsed.workspaces
        : {};
    workspacesStore.set({ ...ws });
  });
}

/** Saved layout names, sorted by locale. */
export function listWorkspaceNames(): string[] {
  return Object.keys(workspacesStore.get()).sort((a, b) => a.localeCompare(b));
}

/** The opaque layout stored under `name`, or null if absent. */
export function getWorkspaceLayout(name: string): unknown | null {
  return workspacesStore.get()[name] ?? null;
}

/* ---------------- Issue #482: layout diff before loading ---------------- */

/** Stable identity of a tab for layout diffs: the file it shows, or the
 *  fileless view type (graph / outline / …). */
function layoutTabKey(tab: { filePath?: unknown; viewType?: unknown }): string {
  if (typeof tab.filePath === "string" && tab.filePath !== "") return `file:${tab.filePath}`;
  return `view:${typeof tab.viewType === "string" ? tab.viewType : "unknown"}`;
}

/** Tab keys of any captured workspace snapshot / live WorkspaceState, in pane
 *  order. Malformed or missing layouts yield an empty list (never throws). */
function collectLayoutTabKeys(layout: unknown): string[] {
  if (typeof layout !== "object" || layout === null) return [];
  const root = (layout as { root?: unknown }).root;
  const keys: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const n = node as { kind?: unknown; tabs?: unknown; children?: unknown };
    if (n.kind === "leaf" && Array.isArray(n.tabs)) {
      for (const tab of n.tabs) {
        if (typeof tab === "object" && tab !== null) {
          keys.push(layoutTabKey(tab as { filePath?: unknown; viewType?: unknown }));
        }
      }
      return;
    }
    if (Array.isArray(n.children)) {
      for (const child of n.children) walk(child);
    }
  };
  walk(root);
  return keys;
}

/** What applying one layout over another would change, tab by tab. */
export interface LayoutLoadImpact {
  /** Tabs open in the current layout. */
  currentTabs: number;
  /** Tabs the incoming layout opens. */
  incomingTabs: number;
  /** Current tabs the incoming layout does not keep — these would be closed. */
  closingTabs: number;
  /** Incoming tabs that are not open right now. */
  openingTabs: number;
  /** Identities (`file:<path>` / `view:<viewType>`) of the tabs that close. */
  closingKeys: string[];
}

/**
 * Diff the current layout against an incoming one before loading it.
 *
 * Tabs are matched as a multiset by identity (`filePath`, or `viewType` for
 * fileless views), so the same file open twice in two panes counts twice.
 * `closingTabs` is the N in "will close your current N tabs".
 */
export function layoutLoadImpact(currentLayout: unknown, incomingLayout: unknown): LayoutLoadImpact {
  const current = collectLayoutTabKeys(currentLayout);
  const incoming = collectLayoutTabKeys(incomingLayout);
  const remaining = new Map<string, number>();
  for (const key of incoming) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const closingKeys: string[] = [];
  for (const key of current) {
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    else closingKeys.push(key);
  }
  let openingTabs = 0;
  for (const left of remaining.values()) openingTabs += left;
  return {
    currentTabs: current.length,
    incomingTabs: incoming.length,
    closingTabs: closingKeys.length,
    openingTabs,
    closingKeys,
  };
}

/** Save (create or overwrite) the layout for `name`, then persist. */
export function saveWorkspaceLayout(
  vault: Vault,
  name: string,
  layout: unknown,
): Promise<void> {
  workspacesStore.set({ ...workspacesStore.get(), [name]: layout });
  return persist(vault);
}

/** A free workspace name derived from `base`: `base` itself when unused, else
 *  `base 2`, `base 3`, … so creating from a preset never clobbers a saved
 *  layout that already carries that name (#474). */
export function uniqueWorkspaceName(base: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Remove the layout for `name` (no-op if absent), then persist. A legitimate
 *  deletion may empty the store — `allowEmpty` lets that write through instead
 *  of being mistaken for a failed init read (#418). */
export function deleteWorkspaceLayout(vault: Vault, name: string): Promise<void> {
  const current = workspacesStore.get();
  if (!Object.prototype.hasOwnProperty.call(current, name)) return Promise.resolve();
  const next = { ...current };
  delete next[name];
  workspacesStore.set(next);
  return persist(vault, { allowEmpty: true });
}

/** Enqueue a write of the current in-memory layouts into workspaces.json,
 *  preserving unknown top-level keys via a fresh read-modify-write. A malformed
 *  existing file aborts the write (never erase Obsidian's data). */
function persist(vault: Vault, options: { allowEmpty?: boolean } = {}): Promise<void> {
  return enqueue(async () => {
    if (!vault.isOpen) {
      console.warn(`[workspaces] vault closed — ${WORKSPACES_CONFIG} write skipped`);
      return;
    }
    // vault-switch race guard: openVaultFlow re-points vault.adapter in place;
    // if that happens between read and write, this vault's layouts would be
    // written into the new vault's file. Capture identity, verify before write.
    const adapterBefore = vault.adapter;

    let root: Record<string, unknown> = {};
    const raw = await vault.adapter.readConfig(WORKSPACES_CONFIG);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw); // throws → chain catches + warns
      if (!isPlainObject(parsed)) {
        throw new Error(
          `${WORKSPACES_CONFIG} is not a JSON object — refusing to overwrite`,
        );
      }
      // an existing file with a non-object `workspaces` is malformed: abort
      // rather than blow away whatever structure Obsidian put there.
      if ("workspaces" in parsed && !isPlainObject(parsed.workspaces)) {
        throw new Error(
          `${WORKSPACES_CONFIG} "workspaces" is not an object — refusing to overwrite`,
        );
      }
      root = { ...parsed };
    }

    // an empty in-memory store + a non-empty on-disk `workspaces` usually means
    // a transient init read failed — refuse to wipe the saved/Obsidian layouts
    // (R45 review), unless the caller explicitly deleted the last layout (#418).
    const store = workspacesStore.get();
    if (
      !options.allowEmpty &&
      Object.keys(store).length === 0 &&
      isPlainObject(root.workspaces) &&
      Object.keys(root.workspaces).length > 0
    ) {
      console.warn(
        `[workspaces] in-memory store empty but ${WORKSPACES_CONFIG} has entries — skipping write to avoid erasing saved layouts`,
      );
      return;
    }

    root.workspaces = store;

    if (vault.adapter !== adapterBefore || !vault.isOpen) {
      console.warn(`[workspaces] vault switched mid-write — ${WORKSPACES_CONFIG} skipped`);
      return; // a queued re-init rebuilds in-memory layouts from the new vault
    }
    await vault.adapter.writeConfig(WORKSPACES_CONFIG, JSON.stringify(root, null, 2));
  });
}
