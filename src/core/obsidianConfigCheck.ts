/**
 * Issue #476 — read-only `.obsidian/` config migration checker (preflight).
 *
 * Answers the migration question "what will ADKM do to each of my Obsidian
 * config files?" without touching `.obsidian/`: the scan only calls
 * `listConfigDir` + `readConfig` on the adapter, never `writeConfig`, so it
 * cannot race the six independent read-modify-write queues that own these
 * files (core/bookmarks.ts, core/workspaces.ts, core/properties.ts,
 * compat/obsidian/themes.ts, compat/obsidian/loader.ts,
 * compat/obsidian/plugin.ts `data.json`). There is deliberately no write-back
 * / one-click migration path here.
 *
 * Every entry is classified into one of four fidelity classes:
 *
 *  - `full`    — ADKM only reads the file, or round-trips it verbatim
 *                (plugin code/themes/snippets; a plugin's own `data.json`
 *                through `loadData`/`saveData`); it is never rewritten.
 *  - `partial` — ADKM parses known keys and rewrites them from its own model;
 *                before writing it re-reads the file and keeps unknown
 *                top-level keys (serialized RMW). The report lists which keys
 *                ADKM rewrites and which unknown keys are currently kept.
 *  - `ignored` — Obsidian's own config files ADKM neither reads nor writes;
 *                they stay on disk untouched (only a full vault backup copies
 *                them). These are the "ignored top-level keys".
 *  - `unknown` — anything else in `.obsidian/`; kept on disk untouched.
 *
 * `snapshots/` is ADKM's own file-recovery store (core/backup/snapshots.ts),
 * not Obsidian config: it is reported separately as ADKM-owned instead of
 * being forced into one of the four classes.
 */
import { t, type I18nKey } from "./i18n";
import type { ConfigDirEntry, VaultAdapter } from "./vault";

/** How ADKM treats one file of `<vault>/.obsidian/` during normal operation. */
export type ObsidianConfigFidelity = "full" | "partial" | "ignored" | "unknown";

/** Fixed display/report order: 完全保真 → 部分保真 → 只读忽略 → 不识别. */
export const OBSIDIAN_FIDELITY_ORDER: readonly ObsidianConfigFidelity[] = [
  "full",
  "partial",
  "ignored",
  "unknown",
];

/** Why a partial file's keys could not be inspected. */
export type ObsidianConfigIssue = "invalid-json" | "unexpected-shape" | "unreadable";

/** One `.obsidian/` file (or an opaque unknown directory) in the report. */
export interface ObsidianConfigEntry {
  /** path relative to `.obsidian/`, forward slashes (e.g. "plugins/dataview/data.json") */
  path: string;
  /** top-level entry name under `.obsidian/` (e.g. "plugins", "app.json") */
  topLevel: string;
  kind: "file" | "dir";
  fidelity: ObsidianConfigFidelity;
  /** ADKM module (relative to `src/`) that handles the file, or null when none does. */
  owner: string | null;
  /** top-level JSON keys ADKM rewrites from its own model (partial files only). */
  managedKeys: string[];
  /** top-level JSON keys present in the file that ADKM leaves untouched (partial files only). */
  preservedKeys: string[];
  /** set when the partial file could not be inspected; the scan still completes. */
  issue?: ObsidianConfigIssue;
}

/** Result of one read-only scan of `<vault>/.obsidian/`. */
export interface ObsidianConfigReport {
  /** true when `.obsidian/` lists at least one entry. */
  hasConfigDir: boolean;
  /** every classified file, grouped in `OBSIDIAN_FIDELITY_ORDER` then sorted by path */
  entries: ObsidianConfigEntry[];
  /** top-level entries present on disk that ADKM ignores (never reads or writes) */
  ignoredTopLevel: string[];
  /** top-level entries present on disk that ADKM does not recognize */
  unknownTopLevel: string[];
  /** ADKM's own directories inside `.obsidian/` (not Obsidian config, not classified) */
  adkmOwnedTopLevel: string[];
  counts: Record<ObsidianConfigFidelity, number>;
}

/** The only adapter surface the scan needs — a write method is not even accepted. */
export type ObsidianConfigReadAdapter = Pick<VaultAdapter, "listConfigDir" | "readConfig">;

/* ---------------- catalog (single source for classification) ---------------- */

interface PartialFileSpec {
  owner: string;
  /** keys ADKM reads/rewrites (absent from the file still counts: a write adds them) */
  managedKeys: readonly string[];
  /** true when the file's whole value is a JSON array (no object keys) */
  arrayValue?: true;
}

/** Top-level RMW files: ADKM rewrites known keys and preserves unknown top-level keys. */
const PARTIAL_TOP_LEVEL_FILES: Readonly<Record<string, PartialFileSpec>> = {
  "bookmarks.json": { owner: "core/bookmarks.ts", managedKeys: ["items"] },
  "workspaces.json": { owner: "core/workspaces.ts", managedKeys: ["workspaces"] },
  "types.json": { owner: "core/properties.ts", managedKeys: ["types"] },
  "appearance.json": {
    owner: "compat/obsidian/themes.ts",
    managedKeys: ["cssTheme", "enabledCssSnippets"],
  },
  "community-plugins.json": {
    owner: "compat/obsidian/loader.ts",
    managedKeys: [],
    arrayValue: true,
  },
};

/** Obsidian's own config files that ADKM neither reads nor writes. */
const IGNORED_TOP_LEVEL_FILES: ReadonlySet<string> = new Set([
  "app.json",
  "backlink.json",
  "command-palette.json",
  "core-plugins.json",
  "core-plugins-migration.json",
  "daily-notes.json",
  "graph.json",
  "hotkeys.json",
  "templates.json",
  "workspace.json",
  "workspace-mobile.json",
  "zk-prefixer.json",
]);

/** Directories inside `.obsidian/` that ADKM owns (file-recovery snapshots, R49). */
const ADKM_OWNED_TOP_LEVEL: Readonly<Record<string, string>> = {
  snapshots: "core/backup/snapshots.ts",
};

/** Known files inside `plugins/<id>/`: read-only load or opaque data round-trip. */
const PLUGIN_FILES: Readonly<Record<string, string>> = {
  "data.json": "compat/obsidian/plugin.ts",
  "manifest.json": "compat/obsidian/loader.ts",
  "main.js": "compat/obsidian/loader.ts",
  "styles.css": "compat/obsidian/loader.ts",
};

/** Known files inside `themes/<dir>/`: read-only CSS injection inputs. */
const THEME_FILES: Readonly<Record<string, string>> = {
  "theme.css": "compat/obsidian/themes.ts",
  "manifest.json": "compat/obsidian/themes.ts",
};

const SNIPPET_OWNER = "compat/obsidian/themes.ts";

/* ---------------- scan ---------------- */

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function listSorted(
  adapter: ObsidianConfigReadAdapter,
  relPath: string,
): Promise<ConfigDirEntry[]> {
  const entries = await adapter.listConfigDir(relPath);
  return [...entries].sort((a, b) => compareNames(a.name, b.name));
}

function entry(
  path: string,
  topLevel: string,
  kind: ObsidianConfigEntry["kind"],
  fidelity: ObsidianConfigFidelity,
  owner: string | null,
): ObsidianConfigEntry {
  return { path, topLevel, kind, fidelity, owner, managedKeys: [], preservedKeys: [] };
}

function partialEntry(path: string, spec: PartialFileSpec): ObsidianConfigEntry {
  return {
    ...entry(path, path, "file", "partial", spec.owner),
    managedKeys: [...spec.managedKeys],
  };
}

async function inspectPartial(
  adapter: ObsidianConfigReadAdapter,
  name: string,
  spec: PartialFileSpec,
): Promise<Pick<ObsidianConfigEntry, "preservedKeys" | "issue">> {
  let raw: string | null;
  try {
    raw = await adapter.readConfig(name);
  } catch {
    return { preservedKeys: [], issue: "unreadable" };
  }
  if (raw === null) {
    // Vanished between listing and read: nothing to inspect, not a problem.
    return { preservedKeys: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { preservedKeys: [], issue: "invalid-json" };
  }
  if (spec.arrayValue) {
    return Array.isArray(parsed)
      ? { preservedKeys: [] }
      : { preservedKeys: [], issue: "unexpected-shape" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { preservedKeys: [], issue: "unexpected-shape" };
  }
  const managed = new Set(spec.managedKeys);
  const preservedKeys = Object.keys(parsed as Record<string, unknown>)
    .filter((key) => !managed.has(key))
    .sort(compareNames);
  return { preservedKeys };
}

async function classifyTopLevelFile(
  adapter: ObsidianConfigReadAdapter,
  name: string,
): Promise<ObsidianConfigEntry> {
  if (Object.hasOwn(PARTIAL_TOP_LEVEL_FILES, name)) {
    const spec = PARTIAL_TOP_LEVEL_FILES[name];
    const inspected = await inspectPartial(adapter, name, spec);
    return { ...partialEntry(name, spec), ...inspected };
  }
  if (IGNORED_TOP_LEVEL_FILES.has(name)) {
    return entry(name, name, "file", "ignored", null);
  }
  return entry(name, name, "file", "unknown", null);
}

async function scanPluginsDir(adapter: ObsidianConfigReadAdapter): Promise<ObsidianConfigEntry[]> {
  const out: ObsidianConfigEntry[] = [];
  for (const child of await listSorted(adapter, "plugins")) {
    const childPath = `plugins/${child.name}`;
    if (!child.isDir) {
      out.push(entry(childPath, "plugins", "file", "unknown", null));
      continue;
    }
    for (const file of await listSorted(adapter, childPath)) {
      const path = `${childPath}/${file.name}`;
      const owner = file.isDir ? undefined : PLUGIN_FILES[file.name];
      out.push(
        owner === undefined
          ? entry(path, "plugins", file.isDir ? "dir" : "file", "unknown", null)
          : entry(path, "plugins", "file", "full", owner),
      );
    }
  }
  return out;
}

async function scanThemesDir(adapter: ObsidianConfigReadAdapter): Promise<ObsidianConfigEntry[]> {
  const out: ObsidianConfigEntry[] = [];
  for (const child of await listSorted(adapter, "themes")) {
    const childPath = `themes/${child.name}`;
    if (!child.isDir) {
      out.push(entry(childPath, "themes", "file", "unknown", null));
      continue;
    }
    for (const file of await listSorted(adapter, childPath)) {
      const path = `${childPath}/${file.name}`;
      const owner = file.isDir ? undefined : THEME_FILES[file.name];
      out.push(
        owner === undefined
          ? entry(path, "themes", file.isDir ? "dir" : "file", "unknown", null)
          : entry(path, "themes", "file", "full", owner),
      );
    }
  }
  return out;
}

async function scanSnippetsDir(adapter: ObsidianConfigReadAdapter): Promise<ObsidianConfigEntry[]> {
  const out: ObsidianConfigEntry[] = [];
  for (const child of await listSorted(adapter, "snippets")) {
    const path = `snippets/${child.name}`;
    const known = !child.isDir && child.name.toLowerCase().endsWith(".css");
    out.push(
      known
        ? entry(path, "snippets", "file", "full", SNIPPET_OWNER)
        : entry(path, "snippets", child.isDir ? "dir" : "file", "unknown", null),
    );
  }
  return out;
}

/**
 * Scan `<vault>/.obsidian/` read-only. Listing errors from the adapter
 * propagate (the caller surfaces them); per-file read/parse failures are
 * recorded on the entry as `issue` and never abort the scan.
 */
export async function scanObsidianConfig(
  adapter: ObsidianConfigReadAdapter,
): Promise<ObsidianConfigReport> {
  const topEntries = await listSorted(adapter, "");
  const entries: ObsidianConfigEntry[] = [];
  const adkmOwnedTopLevel: string[] = [];

  for (const top of topEntries) {
    if (!top.isDir) {
      entries.push(await classifyTopLevelFile(adapter, top.name));
      continue;
    }
    if (top.name === "plugins") {
      entries.push(...(await scanPluginsDir(adapter)));
      continue;
    }
    if (top.name === "themes") {
      entries.push(...(await scanThemesDir(adapter)));
      continue;
    }
    if (top.name === "snippets") {
      entries.push(...(await scanSnippetsDir(adapter)));
      continue;
    }
    if (Object.hasOwn(ADKM_OWNED_TOP_LEVEL, top.name)) {
      adkmOwnedTopLevel.push(top.name);
      continue;
    }
    // Unknown directory: reported opaquely as one entry, never descended into.
    entries.push(entry(top.name, top.name, "dir", "unknown", null));
  }

  const order = new Map(OBSIDIAN_FIDELITY_ORDER.map((fidelity, index) => [fidelity, index]));
  entries.sort(
    (a, b) =>
      (order.get(a.fidelity) ?? 0) - (order.get(b.fidelity) ?? 0) || compareNames(a.path, b.path),
  );

  const counts: Record<ObsidianConfigFidelity, number> = {
    full: 0,
    partial: 0,
    ignored: 0,
    unknown: 0,
  };
  for (const item of entries) counts[item.fidelity] += 1;

  return {
    hasConfigDir: topEntries.length > 0,
    entries,
    ignoredTopLevel: entries
      .filter((item) => item.fidelity === "ignored")
      .map((item) => item.path)
      .sort(compareNames),
    unknownTopLevel: entries
      .filter((item) => item.fidelity === "unknown" && item.path === item.topLevel)
      .map((item) => item.topLevel)
      .sort(compareNames),
    adkmOwnedTopLevel: adkmOwnedTopLevel.sort(compareNames),
    counts,
  };
}

/* ---------------- Markdown report ---------------- */

export interface ObsidianConfigReportOptions {
  /** stamped into the report header when provided (omitted → no timestamp line) */
  generatedAt?: Date;
}

const FIDELITY_LABEL_KEYS: Record<ObsidianConfigFidelity, I18nKey> = {
  full: "settings.obsidianConfigFidelityFull",
  partial: "settings.obsidianConfigFidelityPartial",
  ignored: "settings.obsidianConfigFidelityIgnored",
  unknown: "settings.obsidianConfigFidelityUnknown",
};

const FIDELITY_HINT_KEYS: Record<ObsidianConfigFidelity, I18nKey> = {
  full: "settings.obsidianConfigHintFull",
  partial: "settings.obsidianConfigHintPartial",
  ignored: "settings.obsidianConfigHintIgnored",
  unknown: "settings.obsidianConfigHintUnknown",
};

const ISSUE_KEYS: Record<ObsidianConfigIssue, I18nKey> = {
  "invalid-json": "settings.obsidianConfigIssue.invalid-json",
  "unexpected-shape": "settings.obsidianConfigIssue.unexpected-shape",
  unreadable: "settings.obsidianConfigIssue.unreadable",
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local wall-clock stamp `YYYY-MM-DD HH:mm` (testable: built from Date fields). */
function formatStamp(date: Date): string {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/** Inline code span; paths containing a backtick use a double-backtick fence. */
function codeSpan(text: string): string {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

function codeList(keys: readonly string[]): string {
  return keys.map(codeSpan).join(", ");
}

function partialDetail(entry: ObsidianConfigEntry): string {
  const clauses: string[] = [];
  if (entry.managedKeys.length > 0) {
    clauses.push(t("obsidianConfig.reportManaged", { keys: codeList(entry.managedKeys) }));
  }
  if (entry.preservedKeys.length > 0) {
    clauses.push(t("obsidianConfig.reportPreserved", { keys: codeList(entry.preservedKeys) }));
  }
  return clauses.length > 0 ? `${t("obsidianConfig.reportClauseSep")}${clauses.join(t("obsidianConfig.reportClauseSep"))}` : "";
}

function entryLine(entry: ObsidianConfigEntry): string {
  const head = `${codeSpan(entry.path)}`;
  if (entry.fidelity === "ignored" || entry.fidelity === "unknown") return `- ${head}`;
  const owner = entry.owner === null ? "" : ` — ${entry.owner}`;
  const issue =
    entry.issue === undefined
      ? ""
      : ` ${t("obsidianConfig.reportIssueSuffix", { detail: t(ISSUE_KEYS[entry.issue]) })}`;
  const detail = entry.fidelity === "partial" ? partialDetail(entry) : "";
  return `- ${head}${owner}${issue}${detail}`;
}

/**
 * Render the scan as a Markdown report in the active UI locale (en / zh /
 * zh-Hant through `t`). Pure string builder — no I/O, no writes.
 */
export function renderObsidianConfigReport(
  report: ObsidianConfigReport,
  options: ObsidianConfigReportOptions = {},
): string {
  const lines: string[] = [`# ${t("obsidianConfig.reportTitle")}`, ""];
  lines.push(`> ${t("obsidianConfig.reportIntro")}`, "");
  if (options.generatedAt !== undefined) {
    lines.push(t("obsidianConfig.reportGeneratedAt", { time: formatStamp(options.generatedAt) }), "");
  }

  const hasOwned = report.adkmOwnedTopLevel.length > 0;
  if (report.entries.length === 0 && !hasOwned) {
    lines.push(t("obsidianConfig.reportEmpty"), "");
    return lines.join("\n");
  }

  for (const fidelity of OBSIDIAN_FIDELITY_ORDER) {
    const rows = report.entries.filter((item) => item.fidelity === fidelity);
    if (rows.length === 0) continue;
    lines.push(
      `## ${t("obsidianConfig.reportSection", {
        label: t(FIDELITY_LABEL_KEYS[fidelity]),
        count: rows.length,
      })}`,
      "",
      t(FIDELITY_HINT_KEYS[fidelity]),
      "",
      ...rows.map(entryLine),
      "",
    );
  }

  if (report.ignoredTopLevel.length > 0) {
    lines.push(
      `## ${t("obsidianConfig.reportIgnoredHeading")}`,
      "",
      ...report.ignoredTopLevel.map((name) => `- ${codeSpan(name)}`),
      "",
    );
  }

  if (hasOwned) {
    lines.push(
      `## ${t("obsidianConfig.reportOwnedHeading")}`,
      "",
      ...report.adkmOwnedTopLevel.map((name) => {
        const owner = ADKM_OWNED_TOP_LEVEL[name];
        return owner === undefined ? `- ${codeSpan(name)}` : `- ${codeSpan(name)} — ${owner}`;
      }),
      "",
    );
  }

  return lines.join("\n");
}
