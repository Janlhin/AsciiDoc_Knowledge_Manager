import type { I18nKey } from "./i18n";
import { defaultState } from "./workspace/layout";
import { sanitizeState } from "./workspace/persistence";
import { workspaceStateKey } from "./workspaceKeys";
import type { WorkspaceState } from "./types";

/**
 * Issue #386 — settings & workspace snapshot export/import + current-vault-only
 * layout reset.
 *
 * Security contract (strict whitelist):
 *  - Only the exact literal keys in {@link SNAPSHOT_WHITELIST} are ever read or
 *    written. No dynamic prefix is accepted.
 *  - Secrets (`adkm.llm.secretIndex`, `adkm.llm.secret.*`, `adkm.llm.providers`),
 *    backup directory grants (`BackupSettings.dirToken` inside `adkm.backup` /
 *    `adkm.gitBackup`), plugin trust tables (`geode.plugins.trusted.v1`) and
 *    absolute vault paths (`geode.lastVaultPath`, `geode.recentVaults`,
 *    `geode.workspace.v2:*`, `geode.pluginProfiles.v1.vaults`) are excluded.
 *  - The current vault's layout is exported under a neutral slot
 *    ({@link CURRENT_VAULT_WORKSPACE_SLOT}) so the JSON never carries the
 *    absolute-path localStorage key, and is imported into the *importing*
 *    vault's key.
 *  - Every exported/imported value is additionally checked for absolute paths
 *    and secret/token markers (defence in depth).
 */

export const SNAPSHOT_FORMAT = "adkm.settings-snapshot";
export const SNAPSHOT_VERSION = 1;
export const CURRENT_VAULT_WORKSPACE_SLOT = "currentVaultWorkspace";
const PROFILE_KEY = "geode.pluginProfiles.v1";

export type SnapshotSectionId =
  | "appearance"
  | "editor"
  | "graph"
  | "plugins"
  | "workspace"
  | "system";

export interface SnapshotSectionDef {
  readonly id: SnapshotSectionId;
  readonly labelKey: I18nKey;
  readonly keys: readonly string[];
}

/** Ordered import/export partitions; each owns a disjoint set of literal keys. */
export const SNAPSHOT_SECTIONS: readonly SnapshotSectionDef[] = [
  {
    id: "appearance",
    labelKey: "settings.snapshot.section.appearance",
    keys: [
      "adkm.theme",
      "geode.accentColor",
      "geode.interfaceFont",
      "geode.textFont",
      "geode.monospaceFont",
      "geode.motionIntensity",
      "geode.readableLineLength",
      "geode.readableLineWidth",
      "geode.showLineNumbers",
      "geode.showInlineTitle",
      "geode.showRibbon",
      "geode.showTabTitleBar",
      "geode.showStatusBar",
      "geode.showViewModeToggle",
      "geode.quickFontZoom",
      "geode.rightToLeft",
      "geode.obsidianCss",
      "geode.detectAllExtensions",
      "geode.locale",
      // CR-006: merged settings from PRs #388/#405/#482/#603
      "geode.editorLineHeight",
      "geode.indexProgressInStatusBar",
      "geode.recentFilesWindowDays",
      "geode.recentFilesMode",
      "geode.rightPanelAutoFollowActiveFile",
      "adkm.focus.autoHideSidebars",
    ],
  },
  {
    id: "editor",
    labelKey: "settings.snapshot.section.editor",
    keys: [
      "geode.autoPairBrackets",
      "geode.autoPairMarkdown",
      "geode.smartLists",
      "geode.vimMode",
      "geode.spellcheck",
      "geode.hideReferenceMarks",
      "geode.strictLineBreaks",
      "geode.foldHeading",
      "geode.indentUsingTabs",
      "geode.tabIndentSize",
      "geode.defaultNewTabMode",
      "geode.defaultEditMode",
      "geode.focusNewTab",
      "geode.deleteConfirm",
      "geode.attachmentDeleteMode",
      "geode.newNoteLocation",
      "geode.newNoteFolder",
      "geode.newNoteFormat",
      "geode.attachmentFolder",
      "geode.linkPathFormat",
      "geode.linkUseMarkdown",
      "geode.autoUpdateLinks",
      "geode.adocXrefOpenMode",
      "geode.excludedFiles",
      "geode.uriLinksEnabled",
      "geode.restrictAdocPassthrough",
      "geode.templateFolder",
      "geode.templateDateFormat",
      "geode.templateTimeFormat",
      "geode.dailyNote.folder",
      "geode.dailyNote.format",
      "geode.dailyNote.template",
      "geode.uniqueNote.folder",
      "geode.uniqueNote.format",
      "geode.uniqueNote.template",
      "geode.extractReplaceMode",
      "geode.extractTemplatePath",
      "geode.mergeConfirm",
      "geode.switcherShowExistingOnly",
      "geode.switcherShowAttachments",
      "geode.switcherShowAllTypes",
      "geode.pagePreviewEnabled",
      "geode.pagePreviewRequireModifier",
      "geode.searchCase",
      "geode.searchContext",
      "geode.searchMode",
      "geode.searchSort",
      "geode.tagsDisplay",
      "geode.tagsSort",
      "geode.explorerSort",
      "geode.backlinksContext",
      "geode.propertiesInDocument",
      // CR-006: merged settings from PRs #388/#405/#470/#482/#592/#603
      "geode.adocAttributeHeaderAsProperties",
      "geode.adocCompletionEnabled",
      "geode.adocCompletionMaxItems",
      "geode.adocCompletionRankByRecent",
      "geode.adocInsertLinkSyntax",
      "geode.auditRespectExcludedFiles",
      "geode.backlinksInDocument",
      "geode.dailyNoteExtension",
      "geode.exportPreserveInternalLinks",
      "geode.pasteHtmlAsSyntax",
      "geode.quickCaptureFolder",
      "geode.rememberCursorPerFile",
      "geode.switcherAnchorModeEnabled",
      "geode.switcherMaxResults",
      "adkm.asciidoctor.respectHeaderAttributes",
      "adkm.attachments.dedupeByHash",
      "adkm.review.dueField",
      "adkm.review.maxPerDay",
      "adkm.search.confirmBatchSize",
      "adkm.snippets.folder",
    ],
  },
  {
    id: "graph",
    labelKey: "settings.snapshot.section.graph",
    keys: ["geode.graphPrefs", "geode.graphSnapshots", "geode.auditConfig"],
  },
  {
    id: "plugins",
    labelKey: "settings.snapshot.section.plugins",
    keys: [
      "geode.plugins.enabled.v1",
      "geode.plugins.safeMode.v1",
      "geode.plugins.warningsMuted.v1",
      PROFILE_KEY,
      // CR-006: merged plugin/capability settings
      "adkm.compat.gapLogLimit",
      "geode.pluginDenialLogMax",
    ],
  },
  {
    id: "workspace",
    labelKey: "settings.snapshot.section.workspace",
    keys: ["geode.workspace.v1"],
  },
  {
    id: "system",
    labelKey: "settings.snapshot.section.system",
    keys: [
      "adkm.startupMode",
      "adkm.heavyLoadMode",
      "geode.hotkeyOverrides",
      "geode.readerTts.settings",
      // CR-006: merged startup / backup / keychain / AI / command-chain settings
      "adkm.ai.applyRequireDiff",
      "adkm.workspace.startupTemplate",
      "adkm.workspace.startupTemplateMode",
      "geode.backupIncremental",
      "geode.backupVerifyZip",
      "geode.commandChains",
      "geode.largeNoteEditorWarnKb",
      "geode.secretIdleTimeoutMinutes",
      "geode.vaultHealthDigestOnStartup",
    ],
  },
];

/** Exact literal whitelist (no prefixes, no dynamic keys). */
export const SNAPSHOT_WHITELIST: readonly string[] = SNAPSHOT_SECTIONS.flatMap((s) => s.keys);

const SECTION_BY_KEY = new Map<string, SnapshotSectionDef>(
  SNAPSHOT_SECTIONS.flatMap((section) => section.keys.map((key) => [key, section] as const)),
);
const SECTION_IDS = new Set<string>(SNAPSHOT_SECTIONS.map((s) => s.id));

/** Keys whose stored value must be a JSON object/array (schema validation). */
const JSON_KEYS = new Set<string>([
  "geode.graphPrefs",
  "geode.graphSnapshots",
  "geode.auditConfig",
  "geode.plugins.enabled.v1",
  "geode.hotkeyOverrides",
  "geode.readerTts.settings",
  "geode.commandChains",
  PROFILE_KEY,
]);

const MAX_VALUE_LENGTH = 262_144;

/** Windows drive path, UNC share, or Unix absolute path (including JSON-escaped forms). */
const ABSOLUTE_PATH_RE =
  /(?:^|[^A-Za-z0-9_.-])[A-Za-z]:[\\/]|(?:(?:^|[^A-Za-z0-9_.-])\\\\[^\\/\s]+\\)|(?:(?:^|["\s])\/(?:Users|home|Volumes|mnt|media|opt|var|tmp|root|private|Documents|Desktop)\/)/;
const SECRET_MARKER_RE = /dirToken|secretIndex|adkm\.llm\.secret\.|geode\.plugins\.trusted\.v1/;

/** True when a value may leak a secret, token, or absolute filesystem path. */
export function isUnsafeSnapshotValue(value: string): boolean {
  return ABSOLUTE_PATH_RE.test(value) || SECRET_MARKER_RE.test(value);
}

export interface SettingsSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: typeof SNAPSHOT_VERSION;
  exportedAt: string;
  sections: Record<string, Record<string, string>>;
}

export type SnapshotValidationError =
  | "invalid-json"
  | "invalid-envelope"
  | "invalid-format"
  | "unsupported-version"
  | "invalid-date"
  | "unknown-section"
  | "unknown-key"
  | "invalid-value"
  | "unsafe-value"
  | "invalid-schema";

export type SnapshotValidation =
  | { ok: true; snapshot: SettingsSnapshot }
  | { ok: false; error: SnapshotValidationError };

export interface WorkspaceStateTarget {
  set: (state: WorkspaceState) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — snapshot stays session-local */
  }
}

function removeRaw(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

/** Parse the current-vault workspace slot into a sanitized, serializable string. */
function sanitizeWorkspaceValue(raw: string): string | null {
  try {
    return JSON.stringify(sanitizeState(JSON.parse(raw)));
  } catch {
    return null;
  }
}

/**
 * Export only the global plugin profile (bundles + overrides); the per-vault
 * `vaults` map holds absolute vault paths and is never included.
 */
function sanitizeProfileValue(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const result: Record<string, unknown> = {};
    if (parsed.global !== undefined) result.global = parsed.global;
    if (parsed.migrated !== undefined) result.migrated = parsed.migrated;
    return JSON.stringify(result);
  } catch {
    return null;
  }
}

/** Merge an imported global plugin profile into the current profile store,
 *  preserving its existing per-vault profiles (keyed by absolute vault paths). */
function writeProfileValue(value: string): void {
  try {
    const imported: unknown = JSON.parse(value);
    if (!isPlainObject(imported) || !isPlainObject(imported.global)) return;
    const current: unknown = JSON.parse(readRaw(PROFILE_KEY) ?? "{}");
    const next = isPlainObject(current) ? { ...current } : {};
    next.global = imported.global;
    if (imported.migrated !== undefined) next.migrated = imported.migrated;
    writeRaw(PROFILE_KEY, JSON.stringify(next));
  } catch {
    /* corrupt profile value — ignored */
  }
}

/** Check a key + raw value against both the literal whitelist and value schema. */
function validSnapshotValue(key: string, value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE_LENGTH) {
    return false;
  }
  if (isUnsafeSnapshotValue(value)) return false;
  if (key === CURRENT_VAULT_WORKSPACE_SLOT) {
    return sanitizeWorkspaceValue(value) !== null;
  }
  if (key === PROFILE_KEY) {
    try {
      const parsed: unknown = JSON.parse(value);
      return isPlainObject(parsed) && parsed.vaults === undefined;
    } catch {
      return false;
    }
  }
  if (JSON_KEYS.has(key)) {
    try {
      const parsed: unknown = JSON.parse(value);
      return isPlainObject(parsed) || Array.isArray(parsed);
    } catch {
      return false;
    }
  }
  return true;
}

/** Build a secret-free, absolute-path-free snapshot of the current settings. */
export function exportSettingsSnapshot(vaultPath: string | null | undefined): SettingsSnapshot {
  const sections: Record<string, Record<string, string>> = {};
  for (const section of SNAPSHOT_SECTIONS) {
    const entries: Record<string, string> = {};
    for (const key of section.keys) {
      let value = readRaw(key);
      if (value === null) continue;
      if (key === PROFILE_KEY) {
        const sanitized = sanitizeProfileValue(value);
        if (sanitized !== null) value = sanitized;
        else continue;
      }
      if (!validSnapshotValue(key, value)) continue;
      entries[key] = value;
    }
    if (section.id === "workspace") {
      const currentKey = workspaceStateKey(vaultPath);
      const raw = readRaw(currentKey);
      const sanitized = raw !== null ? sanitizeWorkspaceValue(raw) : null;
      if (sanitized !== null && validSnapshotValue(CURRENT_VAULT_WORKSPACE_SLOT, sanitized)) {
        entries[CURRENT_VAULT_WORKSPACE_SLOT] = sanitized;
      }
    }
    sections[section.id] = entries;
  }
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    exportedAt: new Date().toISOString(),
    sections,
  };
}

/** Strict schema validation — never mutates localStorage. */
export function validateSettingsSnapshot(text: string): SnapshotValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid-json" };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "invalid-envelope" };
  const keys = Object.keys(parsed).sort();
  if (
    JSON.stringify(keys) !==
    JSON.stringify(["exportedAt", "format", "sections", "version"])
  ) {
    return { ok: false, error: "invalid-envelope" };
  }
  if (parsed.format !== SNAPSHOT_FORMAT) return { ok: false, error: "invalid-format" };
  if (parsed.version !== SNAPSHOT_VERSION) return { ok: false, error: "unsupported-version" };
  if (typeof parsed.exportedAt !== "string" || parsed.exportedAt.length > 40) {
    return { ok: false, error: "invalid-date" };
  }
  if (!isPlainObject(parsed.sections)) return { ok: false, error: "invalid-envelope" };

  for (const [sectionId, entries] of Object.entries(parsed.sections)) {
    if (!SECTION_IDS.has(sectionId)) return { ok: false, error: "unknown-section" };
    if (!isPlainObject(entries)) return { ok: false, error: "invalid-schema" };
    for (const [key, value] of Object.entries(entries)) {
      const allowedSection = SECTION_BY_KEY.get(key);
      const isWorkspaceSlot = key === CURRENT_VAULT_WORKSPACE_SLOT && sectionId === "workspace";
      if (!isWorkspaceSlot && allowedSection?.id !== sectionId) {
        return { ok: false, error: "unknown-key" };
      }
      if (!validSnapshotValue(key, value)) {
        return { ok: false, error: isUnsafeSnapshotValue(String(value)) ? "unsafe-value" : "invalid-value" };
      }
    }
  }
  return {
    ok: true,
    snapshot: {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      exportedAt: parsed.exportedAt,
      sections: parsed.sections as Record<string, Record<string, string>>,
    },
  };
}

/** Apply only the selected sections of a validated snapshot. */
export function applySettingsSnapshot(
  snapshot: SettingsSnapshot,
  selectedSections: readonly SnapshotSectionId[],
  vaultPath: string | null | undefined,
  workspaceState?: WorkspaceStateTarget,
): void {
  for (const section of SNAPSHOT_SECTIONS) {
    if (!selectedSections.includes(section.id)) continue;
    const entries = snapshot.sections[section.id];
    if (!entries) continue;
    for (const [key, value] of Object.entries(entries)) {
      if (!validSnapshotValue(key, value)) continue;
      if (key === CURRENT_VAULT_WORKSPACE_SLOT) {
        const sanitized = sanitizeWorkspaceValue(value);
        if (sanitized === null) continue;
        writeRaw(workspaceStateKey(vaultPath), sanitized);
        workspaceState?.set(sanitizeState(JSON.parse(sanitized)));
      } else if (key === PROFILE_KEY) {
        writeProfileValue(value);
      } else {
        writeRaw(key, value);
      }
    }
  }
}

function flattenSnapshot(snapshot: SettingsSnapshot): Map<string, string> {
  const out = new Map<string, string>();
  for (const entries of Object.values(snapshot.sections)) {
    for (const [key, value] of Object.entries(entries)) out.set(key, value);
  }
  return out;
}

/** Restore every whitelisted key to its state before an import or layout reset. */
export function rollbackSettingsSnapshot(
  before: SettingsSnapshot,
  after: SettingsSnapshot,
  vaultPath: string | null | undefined,
  workspaceState?: WorkspaceStateTarget,
): void {
  const beforeMap = flattenSnapshot(before);
  const afterMap = flattenSnapshot(after);
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys(), ...SNAPSHOT_WHITELIST]);
  for (const key of keys) {
    if (key === CURRENT_VAULT_WORKSPACE_SLOT) continue; // handled below
    if (!SECTION_BY_KEY.has(key)) continue;
    const previous = beforeMap.get(key);
    if (previous !== undefined) {
      if (key === PROFILE_KEY) writeProfileValue(previous);
      else writeRaw(key, previous);
    } else if (afterMap.has(key)) {
      removeRaw(key);
    }
  }

  const workspaceKey = workspaceStateKey(vaultPath);
  const previousWorkspace = beforeMap.get(CURRENT_VAULT_WORKSPACE_SLOT);
  if (previousWorkspace !== undefined) {
    const sanitized = sanitizeWorkspaceValue(previousWorkspace);
    if (sanitized !== null) {
      writeRaw(workspaceKey, sanitized);
      workspaceState?.set(sanitizeState(JSON.parse(sanitized)));
    }
  } else if (afterMap.has(CURRENT_VAULT_WORKSPACE_SLOT) || beforeMap.has(CURRENT_VAULT_WORKSPACE_SLOT)) {
    removeRaw(workspaceKey);
    workspaceState?.set(defaultState());
  }
}

/** Delete ONLY the active vault's workspace snapshot key and reset the in-memory layout. */
export function resetCurrentVaultLayout(
  vaultPath: string | null | undefined,
  workspaceState?: WorkspaceStateTarget,
): string | null {
  const key = workspaceStateKey(vaultPath);
  const previous = readRaw(key);
  removeRaw(key);
  workspaceState?.set(defaultState());
  return previous;
}
