/**
 * Regression tests for the static className / SCSS definition gate (#370).
 * Pure source scan: no app boot, no DOM, no fixture files on disk.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditClassStyles,
  collectDefinedClasses,
  findStaticClassNames,
  TRACKED_CLASSES,
} from "../scripts/verify-class-styles.ts";

const ROOT = process.cwd();

function walk(dir: string, pattern: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, pattern, out);
    else if (pattern.test(name)) out.push(full);
  }
  return out;
}

describe("static className / SCSS definition gate (#370)", () => {
  it("extracts only static className literals and ignores comments and templates", () => {
    const text = [
      "// className=\"commented-out\"",
      "/* className=\"block-comment\" */",
      '<div className="settings-card settings-bundle-panel" />',
      '<div className={"settings-bundle-row"} />',
      '<div className={`settings-bundle-${id}`} />',
    ].join("\n");
    expect(findStaticClassNames(text)).toEqual([
      "settings-bundle-panel",
      "settings-bundle-row",
      "settings-card",
    ]);
  });

  it("resolves &- BEM nesting, comma lists and at-rules in SCSS", () => {
    const scss = [
      ".settings-bundle-panel {",
      "  display: flex;",
      "  &-row, &-label { color: var(--text-muted); }",
      "  &__title { font-size: 13px; }",
      "  &:hover { opacity: 1; }",
      "  @media (max-width: 600px) { &-choice { flex-wrap: wrap; } }",
      "}",
    ].join("\n");
    const defined = collectDefinedClasses([scss]);
    for (const name of [
      "settings-bundle-panel",
      "settings-bundle-panel-row",
      "settings-bundle-panel-label",
      "settings-bundle-panel__title",
      "settings-bundle-panel-choice",
    ]) {
      expect(defined.has(name), name).toBe(true);
    }
  });

  it("flags a tracked class whose SCSS rule disappeared", () => {
    const audit = auditClassStyles(
      [{ path: "src/features/settings/settingsSections/PluginsSections.tsx", text: '<div className="settings-bundle-panel" />' }],
      [".settings-card { display: flex; }"],
    );
    expect(audit.missingTracked).toContain("settings-bundle-panel");
  });

  it("keeps every tracked bundle class defined in the real SCSS sources", () => {
    const tsx = walk(join(ROOT, "src"), /\.tsx$/).map((path) => ({
      path: path.replace(/\\/g, "/"),
      text: readFileSync(path, "utf8"),
    }));
    const scss = walk(join(ROOT, "src"), /\.scss$/).map((path) => readFileSync(path, "utf8"));
    const audit = auditClassStyles(tsx, scss);
    expect(audit.missingTracked, "missing bundle SCSS definitions").toEqual([]);
    const jsx = readFileSync(
      join(ROOT, "src/features/settings/settingsSections/PluginsSections.tsx"),
      "utf8",
    );
    for (const name of TRACKED_CLASSES) {
      expect(audit.usedClasses, `${name} used in TSX`).toContain(name);
      expect(findStaticClassNames(jsx), `${name} in PluginsSections.tsx`).toContain(name);
    }
  });
});
