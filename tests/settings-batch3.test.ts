// @vitest-environment jsdom
/**
 * Issue #482 — third-round settings skeleton (review / snippets / batch
 * confirmation / attachment dedupe / focus / workspace startup template /
 * Asciidoctor header attributes / AI diff gate / compat gap log).
 *
 * Locks the issue's settings table: exact `adkm.*` storage keys, defaults,
 * persistence + tolerant parsing, SETTING_ROW_INDEX registration with rendered
 * testids, and en / zh / zh-Hant i18n coverage.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { localizedTexts, setLocale, t, type I18nKey } from "@core/i18n";
import {
  buildSettingsSearchIndex,
  searchSettingsEntries,
  SETTING_ROW_INDEX,
} from "@features/settings/settingsSearch";

type SettingsModule = typeof import("@core/settingsBatch3");

async function freshModule(): Promise<SettingsModule> {
  vi.resetModules();
  return import("@core/settingsBatch3");
}

const settingsUiSource = (): string => {
  // jsdom's import.meta.url is not file:// — resolve from the vitest project root.
  const dir = join(process.cwd(), "src", "features", "settings");
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isFile() && e.name.endsWith(".tsx")) return [readFileSync(join(dir, e.name), "utf8")];
    if (e.isDirectory() && e.name === "settingsSections") {
      const sub = join(dir, e.name);
      return readdirSync(sub).filter((f) => f.endsWith(".tsx")).map((f) => readFileSync(join(sub, f), "utf8"));
    }
    return [];
  }).join("\n");
};

/** The issue's settings table: section / key / default, plus the row registration. */
const EXPECTED_ROWS = [
  { id: "editor-review-due-field", sectionId: "editor", nameKey: "settings.reviewDueField", descKey: "settings.reviewDueFieldDesc", targetTestId: "settings-review-due-field" },
  { id: "editor-review-max-per-day", sectionId: "editor", nameKey: "settings.reviewMaxPerDay", descKey: "settings.reviewMaxPerDayDesc", targetTestId: "settings-review-max-per-day" },
  { id: "templates-snippet-folder", sectionId: "templates", nameKey: "settings.snippetFolder", descKey: "settings.snippetFolderDesc", targetTestId: "settings-snippet-folder" },
  { id: "files-search-confirm-batch-size", sectionId: "files-and-links", nameKey: "settings.searchConfirmBatchSize", descKey: "settings.searchConfirmBatchSizeDesc", targetTestId: "settings-search-confirm-batch-size" },
  { id: "files-attachment-dedupe", sectionId: "files-and-links", nameKey: "settings.attachmentDedupe", descKey: "settings.attachmentDedupeDesc", targetTestId: "settings-attachment-dedupe-toggle" },
  { id: "appearance-focus-auto-hide-sidebars", sectionId: "appearance", nameKey: "settings.focusAutoHideSidebars", descKey: "settings.focusAutoHideSidebarsDesc", targetTestId: "settings-focus-auto-hide-sidebars" },
  { id: "startup-workspace-template", sectionId: "startup", nameKey: "settings.workspaceStartupTemplate", descKey: "settings.workspaceStartupTemplateDesc", targetTestId: "settings-startup-template" },
  { id: "page-preview-respect-header-attributes", sectionId: "page-preview", nameKey: "settings.asciidoctorRespectHeaderAttributes", descKey: "settings.asciidoctorRespectHeaderAttributesDesc", targetTestId: "settings-asciidoctor-respect-header-toggle" },
  { id: "ai-apply-require-diff", sectionId: "ai", nameKey: "settings.aiApplyRequireDiff", descKey: "settings.aiApplyRequireDiffDesc", targetTestId: "settings-ai-apply-require-diff-toggle" },
  { id: "plugins-compat-gap-log-limit", sectionId: "plugins", nameKey: "settings.compatGapLogLimit", descKey: "settings.compatGapLogLimitDesc", targetTestId: "settings-compat-gap-log-limit" },
] as const;

const NEW_KEYS: I18nKey[] = [
  "settings.reviewDueField", "settings.reviewDueFieldDesc",
  "settings.reviewMaxPerDay", "settings.reviewMaxPerDayDesc",
  "settings.snippetFolder", "settings.snippetFolderDesc",
  "settings.searchConfirmBatchSize", "settings.searchConfirmBatchSizeDesc",
  "settings.attachmentDedupe", "settings.attachmentDedupeDesc",
  "settings.focusAutoHideSidebars", "settings.focusAutoHideSidebarsDesc",
  "settings.workspaceStartupTemplate", "settings.workspaceStartupTemplateDesc",
  "settings.asciidoctorRespectHeaderAttributes", "settings.asciidoctorRespectHeaderAttributesDesc",
  "settings.aiApplyRequireDiff", "settings.aiApplyRequireDiffDesc",
  "settings.compatGapLogLimit", "settings.compatGapLogLimitDesc",
  "docaudit.cat.duplicate-anchor",
  "workspaces.loadClosesTabs",
];

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
});

describe("issue #482 settings table — keys and defaults", () => {
  it("uses the exact adkm.* storage keys from the issue", async () => {
    const m = await freshModule();
    expect(m.REVIEW_DUE_FIELD_KEY).toBe("adkm.review.dueField");
    expect(m.REVIEW_MAX_PER_DAY_KEY).toBe("adkm.review.maxPerDay");
    expect(m.SNIPPET_FOLDER_KEY).toBe("adkm.snippets.folder");
    expect(m.SEARCH_CONFIRM_BATCH_SIZE_KEY).toBe("adkm.search.confirmBatchSize");
    expect(m.ATTACHMENT_DEDUPE_BY_HASH_KEY).toBe("adkm.attachments.dedupeByHash");
    expect(m.FOCUS_AUTO_HIDE_SIDEBARS_KEY).toBe("adkm.focus.autoHideSidebars");
    expect(m.WORKSPACE_STARTUP_TEMPLATE_KEY).toBe("adkm.workspace.startupTemplate");
    expect(m.ASCIIDOCTOR_RESPECT_HEADER_ATTRIBUTES_KEY).toBe("adkm.asciidoctor.respectHeaderAttributes");
    expect(m.AI_APPLY_REQUIRE_DIFF_KEY).toBe("adkm.ai.applyRequireDiff");
    expect(m.COMPAT_GAP_LOG_LIMIT_KEY).toBe("adkm.compat.gapLogLimit");
  });

  it("starts at the documented defaults on a clean install", async () => {
    const m = await freshModule();
    expect(m.reviewDueField.get()).toBe("review_due");
    expect(m.reviewMaxPerDay.get()).toBe(20);
    expect(m.snippetFolder.get()).toBe("snippets");
    expect(m.searchConfirmBatchSize.get()).toBe(10);
    expect(m.attachmentDedupeByHash.get()).toBe(true);
    expect(m.focusAutoHideSidebars.get()).toBe(true);
    expect(m.workspaceStartupTemplate.get()).toBe("");
    expect(m.asciidoctorRespectHeaderAttributes.get()).toBe(false);
    expect(m.aiApplyRequireDiff.get()).toBe(true);
    expect(m.compatGapLogLimit.get()).toBe(200);
  });

  it("persists each setting under its key and restores it on reload", async () => {
    const m = await freshModule();
    m.setReviewDueField("SR-Due");
    m.setReviewMaxPerDay(35);
    m.setSnippetFolder("library/snips");
    m.setSearchConfirmBatchSize(25);
    m.setAttachmentDedupeByHash(false);
    m.setFocusAutoHideSidebars(false);
    m.setWorkspaceStartupTemplate("writing");
    m.setAsciidoctorRespectHeaderAttributes(true);
    m.setAiApplyRequireDiff(false);
    m.setCompatGapLogLimit(500);

    expect(localStorage.getItem("adkm.review.dueField")).toBe("SR-Due");
    expect(localStorage.getItem("adkm.review.maxPerDay")).toBe("35");
    expect(localStorage.getItem("adkm.snippets.folder")).toBe("library/snips");
    expect(localStorage.getItem("adkm.search.confirmBatchSize")).toBe("25");
    expect(localStorage.getItem("adkm.attachments.dedupeByHash")).toBe("false");
    expect(localStorage.getItem("adkm.focus.autoHideSidebars")).toBe("false");
    expect(localStorage.getItem("adkm.workspace.startupTemplate")).toBe("writing");
    expect(localStorage.getItem("adkm.asciidoctor.respectHeaderAttributes")).toBe("true");
    expect(localStorage.getItem("adkm.ai.applyRequireDiff")).toBe("false");
    expect(localStorage.getItem("adkm.compat.gapLogLimit")).toBe("500");

    const reloaded = await freshModule();
    expect(reloaded.reviewDueField.get()).toBe("SR-Due");
    expect(reloaded.reviewMaxPerDay.get()).toBe(35);
    expect(reloaded.snippetFolder.get()).toBe("library/snips");
    expect(reloaded.searchConfirmBatchSize.get()).toBe(25);
    expect(reloaded.attachmentDedupeByHash.get()).toBe(false);
    expect(reloaded.focusAutoHideSidebars.get()).toBe(false);
    expect(reloaded.workspaceStartupTemplate.get()).toBe("writing");
    expect(reloaded.asciidoctorRespectHeaderAttributes.get()).toBe(true);
    expect(reloaded.aiApplyRequireDiff.get()).toBe(false);
    expect(reloaded.compatGapLogLimit.get()).toBe(500);

    // The observable stores follow their setters without a reload too.
    expect(m.reviewMaxPerDay.get()).toBe(35);
    expect(m.compatGapLogLimit.get()).toBe(500);
  });

  it("falls back to defaults and clamps out-of-range stored values", async () => {
    localStorage.setItem("adkm.review.dueField", "bad field!");
    localStorage.setItem("adkm.review.maxPerDay", "0");
    localStorage.setItem("adkm.snippets.folder", "");
    localStorage.setItem("adkm.search.confirmBatchSize", "not-a-number");
    localStorage.setItem("adkm.attachments.dedupeByHash", "maybe");
    localStorage.setItem("adkm.focus.autoHideSidebars", "maybe");
    localStorage.setItem("adkm.asciidoctor.respectHeaderAttributes", "maybe");
    localStorage.setItem("adkm.ai.applyRequireDiff", "maybe");
    localStorage.setItem("adkm.compat.gapLogLimit", "999999");

    const m = await freshModule();
    expect(m.reviewDueField.get()).toBe("review_due");
    expect(m.reviewMaxPerDay.get()).toBe(1);
    expect(m.snippetFolder.get()).toBe("");
    expect(m.searchConfirmBatchSize.get()).toBe(10);
    expect(m.attachmentDedupeByHash.get()).toBe(true);
    expect(m.focusAutoHideSidebars.get()).toBe(true);
    expect(m.asciidoctorRespectHeaderAttributes.get()).toBe(false);
    expect(m.aiApplyRequireDiff.get()).toBe(true);
    expect(m.compatGapLogLimit.get()).toBe(10000);
  });

  it("sanitizes writes instead of persisting junk", async () => {
    const m = await freshModule();

    expect(m.sanitizeReviewDueField("  SR-Due  ")).toBe("SR-Due");
    expect(m.sanitizeReviewDueField("-leading")).toBe("review_due");
    expect(m.sanitizeReviewDueField("has space")).toBe("review_due");
    expect(m.sanitizeReviewDueField(7)).toBe("review_due");
    expect(m.sanitizeReviewMaxPerDay(0)).toBe(1);
    expect(m.sanitizeReviewMaxPerDay(12345)).toBe(999);
    expect(m.sanitizeReviewMaxPerDay(12.9)).toBe(12);
    expect(m.sanitizeReviewMaxPerDay("oops")).toBe(20);
    expect(m.sanitizeSearchConfirmBatchSize(0)).toBe(1);
    expect(m.sanitizeSearchConfirmBatchSize(5000)).toBe(1000);
    expect(m.sanitizeSearchConfirmBatchSize("")).toBe(10);
    expect(m.sanitizeCompatGapLogLimit(0)).toBe(1);
    expect(m.sanitizeCompatGapLogLimit(50000)).toBe(10000);
    expect(m.sanitizeCompatGapLogLimit(Number.NaN)).toBe(200);

    m.setReviewDueField("  SR-Due ");
    m.setReviewMaxPerDay(0);
    m.setSearchConfirmBatchSize(99999);
    m.setCompatGapLogLimit(-3);
    expect(localStorage.getItem("adkm.review.dueField")).toBe("SR-Due");
    expect(localStorage.getItem("adkm.review.maxPerDay")).toBe("1");
    expect(localStorage.getItem("adkm.search.confirmBatchSize")).toBe("1000");
    expect(localStorage.getItem("adkm.compat.gapLogLimit")).toBe("1");
  });
});

describe("issue #482 — SETTING_ROW_INDEX registration and settings search", () => {
  it("registers every row in the section named by the issue, with a rendered testid", () => {
    const source = settingsUiSource();
    const entries = buildSettingsSearchIndex();
    for (const expected of EXPECTED_ROWS) {
      const row = SETTING_ROW_INDEX.find((r) => r.id === expected.id);
      expect(row, expected.id).toEqual({ kind: "setting", ...expected });
      expect(
        source.includes(`data-testid="${expected.targetTestId}"`),
        `rendered control missing for ${expected.targetTestId}`,
      ).toBe(true);
      expect(
        entries.some(
          (e) => e.kind === "setting" && e.targetTestId === expected.targetTestId && e.sectionId === expected.sectionId,
        ),
        `index entry missing for ${expected.id}`,
      ).toBe(true);
    }
    // The ten new rows are distinct and do not duplicate an existing row's target.
    const testids = SETTING_ROW_INDEX.map((r) => r.targetTestId);
    expect(new Set(testids).size).toBe(testids.length);
  });

  it("finds each new setting by its English and Chinese label", () => {
    const entries = buildSettingsSearchIndex();
    for (const expected of EXPECTED_ROWS) {
      const enLabel = localizedTexts(expected.nameKey as I18nKey)[0];
      expect(
        searchSettingsEntries(entries, enLabel).some(
          (e) => e.kind === "setting" && e.targetTestId === expected.targetTestId,
        ),
        `${enLabel} → ${expected.targetTestId}`,
      ).toBe(true);
      setLocale("zh");
      const zhLabel = t(expected.nameKey as I18nKey);
      expect(
        searchSettingsEntries(entries, zhLabel).some(
          (e) => e.kind === "setting" && e.targetTestId === expected.targetTestId,
        ),
        `${zhLabel} → ${expected.targetTestId}`,
      ).toBe(true);
      setLocale("en");
    }
  });
});

describe("issue #482 — trilingual i18n coverage", () => {
  it("ships en / zh / zh-Hant text for every key added by this issue", () => {
    for (const key of NEW_KEYS) {
      const texts = localizedTexts(key);
      expect(texts.length, key).toBe(3);
      for (const text of texts) {
        expect(text.length, key).toBeGreaterThan(0);
        expect(text, key).not.toBe(key);
      }
      for (const loc of ["en", "zh", "zh-Hant"] as const) {
        setLocale(loc);
        expect(t(key), `${loc}:${key}`).not.toBe(key);
      }
      setLocale("en");
    }
  });
});
