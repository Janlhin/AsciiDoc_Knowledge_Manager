// @vitest-environment jsdom
/**
 * #370 UI style regression for the plugin bundle / profile panel.
 *
 * b7940a4 merged the bundle/profile JSX into PluginsSections.tsx but deleted
 * all 8 `.settings-bundle-*` rules from settings.scss. jsdom does not lay out
 * and drops `var()`-based shorthand declarations, so this pins computed layout
 * constraints from the injected stylesheet plus the raw `var()` declarations
 * for border/color tokens.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findStaticClassNames } from "../scripts/verify-class-styles.ts";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const SETTINGS_CSS = read("../src/features/settings/settings.scss");

function mountBundlePanel(): void {
  const style = document.createElement("style");
  style.dataset.testid = "settings-bundle-css";
  style.textContent = SETTINGS_CSS;
  document.head.append(style);
  document.body.innerHTML = `
    <div class="settings-card core-plugin-list">
      <div class="settings-bundle-header" data-testid="settings-bundle-group-core">
        <div class="settings-bundle-title">Core</div>
        <div class="setting-desc">Bundle description</div>
        <div class="settings-bundle-meta" data-testid="settings-bundle-requires-core">3 plugins</div>
      </div>
    </div>
    <div class="settings-card settings-bundle-panel" data-testid="settings-bundle-panel">
      <div class="setting-name">Bundle templates</div>
      <div class="setting-desc">Template description</div>
      <div class="settings-bundle-row" data-testid="settings-global-template">
        <span class="settings-bundle-label">Global template</span>
        <label class="settings-bundle-choice"><input type="checkbox" />Core</label>
        <label class="settings-bundle-choice"><input type="checkbox" />Extras</label>
      </div>
      <div class="settings-bundle-row" data-testid="settings-vault-profile">
        <span class="settings-bundle-label">Vault profile</span>
        <label class="settings-bundle-choice"><input type="checkbox" />Core</label>
      </div>
    </div>`;
}

const styleOf = (selector: string): CSSStyleDeclaration => {
  const el = document.querySelector(selector);
  expect(el, `element ${selector} exists`).not.toBeNull();
  return getComputedStyle(el as Element);
};

/** Exact `selector { body }` rule text from settings.scss for var()-based declarations. */
const ruleBody = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^{}]*)\\}`, "m").exec(SETTINGS_CSS);
  expect(match, `rule ${selector} exists in settings.scss`).not.toBeNull();
  return (match as RegExpExecArray)[1];
};

afterEach(() => {
  document.head.querySelectorAll("[data-testid='settings-bundle-css']").forEach((el) => el.remove());
  document.body.innerHTML = "";
});

describe("#370 plugin bundle/profile settings layout", () => {
  it("keeps all 7 bundle classes wired in PluginsSections.tsx", () => {
    const jsx = read("../src/features/settings/settingsSections/PluginsSections.tsx");
    for (const name of [
      "settings-bundle-header",
      "settings-bundle-title",
      "settings-bundle-meta",
      "settings-bundle-panel",
      "settings-bundle-row",
      "settings-bundle-label",
      "settings-bundle-choice",
    ]) {
      expect(findStaticClassNames(jsx), `${name} in PluginsSections.tsx`).toContain(name);
    }
  });

  it("restores the panel and row layout constraints from settings.scss", () => {
    mountBundlePanel();
    const panel = styleOf(".settings-bundle-panel");
    expect(panel.display).toBe("flex");
    expect(panel.flexDirection).toBe("column");
    expect(panel.gap).toBe("8px");
    expect(panel.marginBottom).toBe("18px");
    expect(panel.padding).toBe("14px 16px");

    const row = styleOf(".settings-bundle-row");
    expect(row.display).toBe("flex");
    expect(row.flexWrap).toBe("wrap");
    expect(row.alignItems).toBe("center");
    expect(row.paddingTop).toBe("6px");
    expect(ruleBody(".settings-bundle-row")).toContain("border-top: 1px solid var(--border)");
  });

  it("restores label, choice, header, title and meta typography", () => {
    mountBundlePanel();
    const label = styleOf(".settings-bundle-label");
    expect(label.fontSize).toBe("12px");
    expect(label.fontWeight).toBe("600");
    expect(ruleBody(".settings-bundle-label")).toContain("color: var(--text-muted)");

    const choice = styleOf(".settings-bundle-choice");
    // jsdom normalizes inline-flex to flex in getComputedStyle; pin the declaration too.
    expect(ruleBody(".settings-bundle-choice")).toContain("display: inline-flex");
    expect(choice.alignItems).toBe("center");
    expect(choice.gap).toBe("6px");
    expect(choice.fontSize).toBe("12px");
    expect(choice.cursor).toBe("pointer");
    expect(ruleBody(".settings-bundle-choice")).toContain("color: var(--text-normal)");

    const header = styleOf(".settings-bundle-header");
    expect(header.padding).toBe("14px 0px 10px");
    expect(ruleBody(".settings-bundle-header")).toContain(
      "border-top: 1px solid var(--border-strong)",
    );
    expect(ruleBody(".settings-bundle-header:first-child")).toContain("border-top: none");

    const title = styleOf(".settings-bundle-title");
    expect(title.fontSize).toBe("13px");
    expect(title.fontWeight).toBe("600");
    expect(ruleBody(".settings-bundle-title")).toContain("color: var(--text-normal)");

    const meta = styleOf(".settings-bundle-meta");
    expect(meta.marginTop).toBe("4px");
    expect(meta.fontSize).toBe("11px");
    expect(ruleBody(".settings-bundle-meta")).toContain("color: var(--text-faint)");
  });
});
