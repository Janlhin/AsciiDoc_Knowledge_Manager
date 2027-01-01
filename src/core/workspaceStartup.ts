/**
 * Issue #474 — startup workspace template setting.
 *
 * `adkm.workspace.startupTemplate` (default "" = restore the last layout) names
 * the preset applied when a vault opens. Because `Workspace.applyLayout()`
 * persists the layout it applies, an unconditional boot-time apply would
 * overwrite the user's saved last layout; the setting therefore ships with an
 * explicit apply gate (`adkm.workspace.startupTemplateMode`):
 *
 *   - "first"  (default) — ONLY seed a vault that has no saved layout snapshot
 *     yet. An existing last layout is never replaced;
 *   - "always"            — explicit opt-in to apply the template on every
 *     vault open. The startup apply is persisted-suppressed, so the saved last
 *     layout stays intact on disk/localStorage; the template only shapes the
 *     layout the session starts from.
 *
 * Machine-local (localStorage), like `startupMode` — it must not be written
 * into the user's vault.
 */
import { Store } from "./store";
import { isWorkspacePresetId, type WorkspacePresetId } from "./workspacePresets";

export const STARTUP_TEMPLATE_STORAGE_KEY = "adkm.workspace.startupTemplate";
export const STARTUP_TEMPLATE_MODE_STORAGE_KEY = "adkm.workspace.startupTemplateMode";

/** "" = restore last layout; otherwise a preset id. */
export type WorkspaceStartupTemplate = "" | WorkspacePresetId;
/** "first" = only seed a vault with no saved layout; "always" = explicit every-open apply. */
export type StartupTemplateMode = "first" | "always";

/** Tolerant parse: anything unrecognised (or corrupt/absent) means the default,
 *  "" = restore the last layout. */
export function normalizeStartupTemplate(raw: unknown): WorkspaceStartupTemplate {
  return isWorkspacePresetId(raw) ? raw : "";
}

/** Tolerant parse: only "always" opts in; everything else stays on "first". */
export function normalizeStartupTemplateMode(raw: unknown): StartupTemplateMode {
  return raw === "always" ? "always" : "first";
}

function readInitialTemplate(): WorkspaceStartupTemplate {
  try {
    return normalizeStartupTemplate(localStorage.getItem(STARTUP_TEMPLATE_STORAGE_KEY));
  } catch {
    return "";
  }
}

function readInitialMode(): StartupTemplateMode {
  try {
    return normalizeStartupTemplateMode(localStorage.getItem(STARTUP_TEMPLATE_MODE_STORAGE_KEY));
  } catch {
    return "first";
  }
}

export const startupTemplate = new Store<WorkspaceStartupTemplate>(readInitialTemplate());
export const startupTemplateMode = new Store<StartupTemplateMode>(readInitialMode());

export function setStartupTemplate(value: WorkspaceStartupTemplate): void {
  const next = normalizeStartupTemplate(value);
  startupTemplate.set(next);
  try {
    localStorage.setItem(STARTUP_TEMPLATE_STORAGE_KEY, next);
  } catch {
    /* storage unavailable — the choice still applies to this session */
  }
}

export function setStartupTemplateMode(mode: StartupTemplateMode): void {
  const next = normalizeStartupTemplateMode(mode);
  startupTemplateMode.set(next);
  try {
    localStorage.setItem(STARTUP_TEMPLATE_MODE_STORAGE_KEY, next);
  } catch {
    /* storage unavailable — the choice still applies to this session */
  }
}
