// @vitest-environment jsdom
/**
 * Issue #470 — spaced-repetition review queue (MVP).
 *
 * Covers the acceptance criteria end to end at the unit level:
 *  - due filter `:review_due: <= today` across AsciiDoc header attributes and
 *    Markdown YAML frontmatter (no private database);
 *  - rating write-back (`:review_due:` + `:review_interval:`) through the
 *    byte-preserving property builders, reusing the DocumentManager handle +
 *    flush queue for open buffers and `vault.modify` for closed files;
 *  - settings `adkm.review.dueField` (default `review_due`) and
 *    `adkm.review.maxPerDay` (default 20);
 *  - builtin plugin default-off, `review:open-due` command, left-panel wiring.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyReviewRating,
  buildSetAdocAttribute,
  listDueReviews,
  loadReviewSettings,
  parseDueDate,
  readNoteField,
  REVIEW_DUE_FIELD_DEFAULT,
  REVIEW_DUE_FIELD_SETTING,
  REVIEW_INTERVAL_FIELD,
  REVIEW_MAX_PER_DAY_DEFAULT,
  REVIEW_MAX_PER_DAY_SETTING,
  reviewSettings,
  sanitizeDueField,
  sanitizeMaxPerDay,
  scheduleForRating,
  setReviewDueField,
  setReviewMaxPerDay,
  todayIso,
  addDaysIso,
  spliceEdit,
} from "@core/review";
import { parseDocument, MetadataIndex } from "@core/metadata";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { EventBus } from "@core/events";
import { DocumentManager } from "@core/documents";
import { CommandRegistry, getCommandName } from "@core/commands";
import {
  getPluginDescription,
  getPluginName,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { t, type I18nKey } from "@core/i18n";
import { resolveLeftPanel } from "@features/explorer/explorerPanel";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { reviewPlugin } from "../src/plugins/review";

const TODAY = "2026-06-15";

beforeEach(() => {
  localStorage.clear();
  setReviewDueField(REVIEW_DUE_FIELD_DEFAULT);
  setReviewMaxPerDay(REVIEW_MAX_PER_DAY_DEFAULT);
});

describe("review settings (adkm.review.*)", () => {
  it("defaults to dueField review_due and maxPerDay 20", () => {
    localStorage.clear();
    expect(loadReviewSettings()).toEqual({
      dueField: REVIEW_DUE_FIELD_DEFAULT,
      maxPerDay: REVIEW_MAX_PER_DAY_DEFAULT,
    });
    expect(REVIEW_DUE_FIELD_SETTING).toBe("adkm.review.dueField");
    expect(REVIEW_MAX_PER_DAY_SETTING).toBe("adkm.review.maxPerDay");
    expect(REVIEW_DUE_FIELD_DEFAULT).toBe("review_due");
    expect(REVIEW_MAX_PER_DAY_DEFAULT).toBe(20);
    expect(REVIEW_INTERVAL_FIELD).toBe("review_interval");
  });

  it("persists dueField (including Obsidian SR-Due) and rejects invalid names", () => {
    setReviewDueField("SR-Due");
    expect(reviewSettings.get().dueField).toBe("SR-Due");
    expect(localStorage.getItem("adkm.review.dueField")).toBe("SR-Due");
    expect(loadReviewSettings().dueField).toBe("SR-Due");

    for (const bad of ["", "   ", "bad field", "-leading", "a:b", "x\ny"]) {
      setReviewDueField(bad);
      expect(reviewSettings.get().dueField, `bad value: ${JSON.stringify(bad)}`).toBe(
        REVIEW_DUE_FIELD_DEFAULT,
      );
    }
    expect(sanitizeDueField("  SR-Due  ")).toBe("SR-Due");
  });

  it("persists maxPerDay and clamps invalid values", () => {
    setReviewMaxPerDay(5);
    expect(reviewSettings.get().maxPerDay).toBe(5);
    expect(localStorage.getItem("adkm.review.maxPerDay")).toBe("5");
    expect(loadReviewSettings().maxPerDay).toBe(5);

    setReviewMaxPerDay(2.9);
    expect(reviewSettings.get().maxPerDay).toBe(2);
    setReviewMaxPerDay(0);
    expect(reviewSettings.get().maxPerDay).toBe(1);
    setReviewMaxPerDay(-3);
    expect(reviewSettings.get().maxPerDay).toBe(1);
    setReviewMaxPerDay(Number.NaN);
    expect(reviewSettings.get().maxPerDay).toBe(REVIEW_MAX_PER_DAY_DEFAULT);
    expect(sanitizeMaxPerDay("12")).toBe(12);
    expect(sanitizeMaxPerDay(undefined)).toBe(REVIEW_MAX_PER_DAY_DEFAULT);
  });
});

describe("due date parsing", () => {
  it("accepts ISO calendar dates and rejects malformed or impossible dates", () => {
    expect(parseDueDate("2026-01-05")).toBe("2026-01-05");
    expect(parseDueDate("2026-01-05T10:30:00")).toBe("2026-01-05");
    expect(parseDueDate(" 2026-01-05 ")).toBe("2026-01-05");
    for (const bad of ["", "2026-1-5", "2026-02-30", "2026-13-01", "2026-00-10", "tomorrow", null, undefined]) {
      expect(parseDueDate(bad), `bad: ${String(bad)}`).toBeNull();
    }
  });

  it("computes local today and day offsets", () => {
    expect(todayIso(new Date(2026, 5, 15, 23, 59))).toBe("2026-06-15");
    expect(addDaysIso("2026-06-15", 1)).toBe("2026-06-16");
    expect(addDaysIso("2026-06-15", 7)).toBe("2026-06-22");
    expect(addDaysIso("2026-12-30", 7)).toBe("2027-01-06");
    expect(addDaysIso("2026-06-15", 0)).toBe("2026-06-15");
  });

  it("maps the three rating buttons to due + interval", () => {
    expect(scheduleForRating("again", TODAY)).toEqual({ due: "2026-06-15", interval: 0 });
    expect(scheduleForRating("tomorrow", TODAY)).toEqual({ due: "2026-06-16", interval: 1 });
    expect(scheduleForRating("week", TODAY)).toEqual({ due: "2026-06-22", interval: 7 });
  });
});

describe("readNoteField — header attributes and YAML frontmatter", () => {
  it("reads AsciiDoc attributes case-insensitively (the parser's effective value wins)", () => {
    const meta = parseDocument(
      "note.adoc",
      "= Title\n:Review_Due: 2020-01-02\n:review_interval: 3\n\n== Body\n:author: me\n",
    );
    expect(readNoteField(meta, "review_due")).toBe("2020-01-02");
    expect(readNoteField(meta, "REVIEW_DUE")).toBe("2020-01-02");
    expect(readNoteField(meta, "review_interval")).toBe("3");
    expect(readNoteField(meta, "author")).toBe("me");
    expect(readNoteField(meta, "missing")).toBeNull();

    // A4 parser semantics: a later body assignment overrides the header value
    const overridden = parseDocument(
      "n.adoc",
      "= T\n:review_due: 2020-01-01\n\n:review_due: 2020-02-02\n",
    );
    expect(readNoteField(overridden, "review_due")).toBe("2020-02-02");
  });

  it("reads Markdown YAML frontmatter case-insensitively", () => {
    const meta = parseDocument(
      "note.md",
      "---\nSR-Due: 2020-03-04\nreview_interval: 5\n---\n# Note\n",
    );
    expect(readNoteField(meta, "SR-Due")).toBe("2020-03-04");
    expect(readNoteField(meta, "sr-due")).toBe("2020-03-04");
    expect(readNoteField(meta, "review_due")).toBeNull();
    expect(readNoteField(meta, "review_interval")).toBe("5");
  });
});

describe("listDueReviews — :review_due: <= today", () => {
  const metas = [
    parseDocument("adoc-due.adoc", "= A\n:review_due: 2020-01-02\n:review_interval: 3\n\nBody\n"),
    parseDocument("adoc-today.adoc", "= B\n:review_due: 2026-06-15\n\nBody\n"),
    parseDocument("adoc-future.adoc", "= C\n:review_due: 2026-06-16\n\nBody\n"),
    parseDocument("adoc-none.adoc", "= D\n\nNo attributes here\n"),
    parseDocument("adoc-bad.adoc", "= F\n:review_due: someday\n\nBody\n"),
    parseDocument("md-due.md", "---\nreview_due: 2020-01-01\n---\n# M\n"),
    parseDocument("md-future.md", "---\nreview_due: 2030-01-01\n---\n# N\n"),
  ];

  it("keeps only notes due today or earlier, sorted by due date then path", () => {
    const due = listDueReviews(metas, { today: TODAY });
    expect(due).toEqual([
      { path: "md-due.md", due: "2020-01-01", interval: null },
      { path: "adoc-due.adoc", due: "2020-01-02", interval: 3 },
      { path: "adoc-today.adoc", due: "2026-06-15", interval: null },
    ]);
  });

  it("caps the queue with maxPerDay", () => {
    const two = listDueReviews(metas, { today: TODAY, maxPerDay: 2 });
    expect(two.map((d) => d.path)).toEqual(["md-due.md", "adoc-due.adoc"]);
    expect(listDueReviews(metas, { today: TODAY, maxPerDay: 1 }).map((d) => d.path)).toEqual([
      "md-due.md",
    ]);
  });

  it("reads the indexed effective attributes (AsciiDoc body attributes included)", () => {
    // the A4 parser records header + body `:attr:` lines into adocAttributes;
    // the review filter reads that indexed table as-is
    const meta = parseDocument("body.adoc", "= E\n\nBody first\n:review_due: 2020-01-01\n");
    expect(listDueReviews([meta], { today: TODAY })).toEqual([
      { path: "body.adoc", due: "2020-01-01", interval: null },
    ]);
  });

  it("honours the adkm.review.dueField setting (Obsidian Spaced Repetition SR-Due)", () => {
    const sr = [
      parseDocument("sr.md", "---\nSR-Due: 2020-01-01\nreview_due: 2099-01-01\n---\n# SR\n"),
    ];
    expect(listDueReviews(sr, { today: TODAY }).map((d) => d.path)).toEqual([]);
    expect(listDueReviews(sr, { today: TODAY, dueField: "SR-Due" })).toEqual([
      { path: "sr.md", due: "2020-01-01", interval: null },
    ]);
  });
});

describe("buildSetAdocAttribute — AsciiDoc header write-back", () => {
  const apply = (content: string, name: string, value: string): string | null => {
    const edit = buildSetAdocAttribute(content, name, value);
    return edit === null ? null : spliceEdit(content, edit);
  };

  it("replaces an existing header attribute in place, preserving neighbours and casing", () => {
    const content = "= Title\n:Review_Due: 2020-01-02\n:author: me\n\nBody\n";
    expect(apply(content, "review_due", "2026-06-15")).toBe(
      "= Title\n:Review_Due: 2026-06-15\n:author: me\n\nBody\n",
    );
  });

  it("inserts a new attribute after the title and existing header attributes", () => {
    expect(apply("= Title\n:author: me\n\nBody\n", "review_due", "2026-06-15")).toBe(
      "= Title\n:author: me\n:review_due: 2026-06-15\n\nBody\n",
    );
    expect(apply("= Title\n\nBody\n", "review_due", "2026-06-15")).toBe(
      "= Title\n:review_due: 2026-06-15\n\nBody\n",
    );
  });

  it("inserts at the top when the document has no title or header attributes", () => {
    expect(apply("Some body text\n", "review_due", "2026-06-15")).toBe(
      ":review_due: 2026-06-15\nSome body text\n",
    );
  });

  it("never rewrites a body-level attribute line", () => {
    const content = "= Title\n\nBody\n:review_interval: 1\n";
    expect(apply(content, "review_interval", "7")).toBe(
      "= Title\n:review_interval: 7\n\nBody\n:review_interval: 1\n",
    );
  });

  it("rejects unsafe attribute names or values", () => {
    expect(buildSetAdocAttribute("Body\n", "bad name", "x")).toBeNull();
    expect(buildSetAdocAttribute("Body\n", "x:y", "x")).toBeNull();
    expect(buildSetAdocAttribute("Body\n", "", "x")).toBeNull();
    expect(buildSetAdocAttribute("Body\n", "review_due", "2026-01-01\ninject")).toBeNull();
  });
});

interface Ctx {
  vault: Vault;
  adapter: MemoryVaultAdapter;
  events: EventBus;
  documents: DocumentManager;
  metadata: MetadataIndex;
}

async function makeCtx(seed: Record<string, string>): Promise<Ctx> {
  const adapter = new MemoryVaultAdapter(seed);
  const events = new EventBus();
  const vault = new Vault(adapter, events);
  await vault.load();
  const documents = new DocumentManager(vault, events);
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  return { vault, adapter, events, documents, metadata };
}

describe("applyReviewRating — write-back through document header / YAML", () => {
  it("writes :review_due: and :review_interval: into a closed .adoc file", async () => {
    const ctx = await makeCtx({
      "a.adoc": "= A\n:review_due: 2020-01-01\n:author: me\n\nBody stays.\n",
    });
    const res = await applyReviewRating(ctx, "a.adoc", "week", { dueField: "review_due", today: TODAY });
    expect(res).toEqual({ ok: true, due: "2026-06-22", interval: 7 });

    const text = await ctx.vault.readFresh("a.adoc");
    expect(text).toContain(":review_due: 2026-06-22");
    expect(text).toContain(":review_interval: 7");
    expect(text).toContain(":author: me");
    expect(text).toContain("Body stays.");
    // the index reflects the new header attributes (panel refreshes off it)
    expect(ctx.metadata.getMetadata("a.adoc")?.adocAttributes?.review_due).toBe("2026-06-22");
    expect(ctx.metadata.getMetadata("a.adoc")?.adocAttributes?.review_interval).toBe("7");
  });

  it("maps again / tomorrow / week to today+0, today+1, today+7", async () => {
    const ctx = await makeCtx({
      "again.adoc": "= A\n:review_due: 2020-01-01\n\nBody\n",
      "tomorrow.adoc": "= T\n:review_due: 2020-01-01\n\nBody\n",
    });
    expect(await applyReviewRating(ctx, "again.adoc", "again", { today: TODAY })).toEqual({
      ok: true,
      due: "2026-06-15",
      interval: 0,
    });
    expect(await ctx.vault.readFresh("again.adoc")).toContain(":review_interval: 0");

    expect(await applyReviewRating(ctx, "tomorrow.adoc", "tomorrow", { today: TODAY })).toEqual({
      ok: true,
      due: "2026-06-16",
      interval: 1,
    });
    expect(await ctx.vault.readFresh("tomorrow.adoc")).toContain(":review_interval: 1");
  });

  it("writes YAML frontmatter for .md notes and honours a custom dueField", async () => {
    const ctx = await makeCtx({
      "b.md": "---\nSR-Due: 2020-01-02\ntitle: B\n---\n# B\n",
    });
    const res = await applyReviewRating(ctx, "b.md", "tomorrow", {
      dueField: "SR-Due",
      today: TODAY,
    });
    expect(res.ok).toBe(true);
    const text = await ctx.vault.readFresh("b.md");
    expect(text).toContain("SR-Due: 2026-06-16");
    expect(text).toContain("review_interval: 1");
    expect(text).toContain("title: B");
    expect(text).toContain("# B");
  });

  it("reuses the open DocumentHandle + flush queue instead of vault.modify", async () => {
    const ctx = await makeCtx({ "open.adoc": "= Open\n:review_due: 2020-01-01\n\nBody\n" });
    const handle = await ctx.documents.acquire("open.adoc");
    const applySpy = vi.spyOn(handle, "applyExternalEdits");
    const flushSpy = vi.spyOn(handle, "flush");

    const res = await applyReviewRating(ctx, "open.adoc", "week", {
      dueField: "review_due",
      today: TODAY,
    });
    expect(res.ok).toBe(true);
    // each field goes through the shared handle (dirty + debounced save + undo)
    expect(applySpy).toHaveBeenCalledTimes(2);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(handle.getText()).toContain(":review_due: 2026-06-22");
    expect(handle.getText()).toContain(":review_interval: 7");
    // the flush landed the buffer on disk
    expect(await ctx.adapter.readFile("open.adoc")).toContain(":review_due: 2026-06-22");
    expect(ctx.metadata.getMetadata("open.adoc")?.adocAttributes?.review_due).toBe("2026-06-22");
    handle.release();
  });

  it("refuses the whole write when a field cannot be edited safely", async () => {
    // review_interval is an opaque block scalar — buildSetProperty refuses to
    // rewrite it, so the WHOLE rating is abandoned (no partial due-date write)
    const original = "---\nreview_due: 2020-01-01\nreview_interval: |\n  3\n---\n# Opaque\n";
    const ctx = await makeCtx({ "opaque.md": original });
    const res = await applyReviewRating(ctx, "opaque.md", "week", {
      dueField: "review_due",
      today: TODAY,
    });
    expect(res.ok).toBe(false);
    expect(await ctx.adapter.readFile("opaque.md")).toBe(original);
  });

  it("defaults the due field to the persisted adkm.review.dueField setting", async () => {
    setReviewDueField("SR-Due");
    const ctx = await makeCtx({ "c.md": "---\nSR-Due: 2020-01-01\n---\n# C\n" });
    const res = await applyReviewRating(ctx, "c.md", "week", { today: TODAY });
    expect(res.ok).toBe(true);
    expect(await ctx.vault.readFresh("c.md")).toContain("SR-Due: 2026-06-22");
  });
});

describe("review builtin plugin + panel registry wiring", () => {
  const ID = "review";

  function harness() {
    const commands = new CommandRegistry();
    const setLeftPanel = vi.fn();
    const app = {
      vault: {},
      metadata: { getAll: () => [], getMetadata: () => undefined },
      events: { on: () => () => {} },
      workspace: { setLeftPanel, state: { get: () => ({}) }, getActiveFile: () => null },
      documents: { get: () => null },
      commands,
    } as unknown as Omit<AppHandle, "ui">;
    const manager = new PluginManager(app);
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());
    return { manager, commands, setLeftPanel };
  }

  it("is a registered builtin row that is disabled by default", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === ID);
    expect(row?.pluginId).toBe(ID);
    expect(row?.defaultEnabled).toBe(false);
    expect(builtinDefaultEnabledMap()[ID]).toBe(false);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(reviewPlugin)).not.toBe("settings.corePlugin.review");
    expect(getPluginDescription(reviewPlugin)).not.toBe("settings.corePlugin.reviewDesc");
    expect(t("settings.corePlugin.review" as I18nKey)).not.toBe("settings.corePlugin.review");
    expect(t("cmd.reviewOpenDue" as I18nKey)).not.toBe("cmd.reviewOpenDue");
  });

  it("registers review:open-due only while enabled and opens the review panel", async () => {
    const h = harness();
    await h.manager.register(reviewPlugin, "builtin", { enabled: false });
    expect(h.manager.isEnabled(ID)).toBe(false);
    expect(h.commands.list().some((c) => c.id === "review:open-due")).toBe(false);

    await h.manager.enable(ID);
    const cmd = h.commands.list().find((c) => c.id === "review:open-due");
    expect(cmd).toBeDefined();
    expect(getCommandName(cmd!)).toBe(t("cmd.reviewOpenDue"));
    cmd?.callback();
    expect(h.setLeftPanel).toHaveBeenCalledExactlyOnceWith("review");

    h.manager.disable(ID);
    expect(h.commands.list().some((c) => c.id === "review:open-due")).toBe(false);
  });

  it("is a plugin-gated left-sidebar panel resolved by resolveLeftPanel", () => {
    expect(resolveLeftPanel("review", null, true, true)).toBe("review");
    expect(resolveLeftPanel("review", null, false, false)).toBe("review");
    expect(resolveLeftPanel("review", "obsidian:view:recent", true, true)).toBe("compat");
    // unknown / stale ids still degrade to search → explorer → null as before
    expect(resolveLeftPanel("stale-id", null, true, true)).toBe("search");
    expect(resolveLeftPanel("stale-id", null, false, false)).toBeNull();
  });

  it("wires the review panel into the shell (plugin-gated ribbon entry + left body)", () => {
    const app = readFileSync(join(process.cwd(), "src/app/App.tsx"), "utf8");
    expect(app).toContain('const reviewEnabled = app.plugins.isEnabled("review")');
    expect(app).toContain('ws.leftPanel === "review" && !reviewEnabled');
    expect(app).toContain('resolvedLeft === "review"');
    expect(app).toContain('testid="ribbon-review"');
  });
});
