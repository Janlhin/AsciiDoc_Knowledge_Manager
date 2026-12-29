// @vitest-environment jsdom
/**
 * issue #69: the startup radio rows must stay left-aligned even though the
 * Obsidian compat layer is imported AFTER settings.scss and defines a generic
 * `.setting-item { justify-content: space-between }`. This test reproduces
 * that real stylesheet order in jsdom and pins the local, higher-specificity
 * override without changing the global compat rule.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const read = (p: string) => {
  const file = fileURLToPath(new URL(p, import.meta.url));
  if (!p.endsWith("SettingsModal.tsx")) return readFileSync(file, "utf8");
  const partsDir = join(dirname(file), "settingsSections");
  const parts = existsSync(partsDir)
    ? readdirSync(partsDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .sort()
        .map((name) => readFileSync(join(partsDir, name), "utf8"))
    : [];
  return [readFileSync(file, "utf8"), ...parts].join("\n");
};

afterEach(() => {
  document.head.querySelectorAll("[data-testid='layout-css']").forEach((el) => el.remove());
  document.body.innerHTML = "";
});

describe("startup settings radio layout", () => {
  it("keeps radio rows left-aligned after the later compat stylesheet loads", () => {
    // main.tsx loads App (→ settings.scss) before the compat loader (→ compat.scss)
    const style = document.createElement("style");
    style.dataset.testid = "layout-css";
    style.textContent = read("../src/features/settings/settings.scss") + read("../src/compat/obsidian/compat.scss");
    document.head.append(style);

    document.body.innerHTML = `
      <div class="settings-card" role="radiogroup">
        <label class="setting-item setting-item-choice"><input type="radio"><div class="setting-info"><div class="setting-name">restore</div></div></label>
        <label class="setting-item setting-item-choice"><input type="radio"><div class="setting-info"><div class="setting-name">fresh</div></div></label>
      </div>
      <div class="setting-item"><div class="setting-item-info">ordinary row</div></div>`;

    const rows = [...document.querySelectorAll(".setting-item-choice")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(getComputedStyle(row).justifyContent).toBe("flex-start");
    }

    // The global compat layout must remain untouched for every other page.
    const plain = document.querySelector(".setting-item:not(.setting-item-choice)");
    expect(plain).not.toBeNull();
    expect(getComputedStyle(plain!).justifyContent).toBe("space-between");

    // The trailing startup hint is intentionally a separate global note, not
    // the second paragraph of the "fresh" option; keep that DOM contract.
    const section = read("../src/features/settings/SettingsModal.tsx");
    expect(section).toMatch(/<div className="setting-desc" data-testid="settings-startup-hint">/);
  });
});
