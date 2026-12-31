/**
 * Issue #373: fail stylelint when a stylesheet references a CSS custom property
 * that is neither declared in SCSS sources under src nor in the explicit runtime-injected
 * allow-list configured in `.stylelintrc.json`.
 *
 * Palette literals must stay runtime CSS custom properties (AGENTS.md), so a
 * typo such as `var(--bg-secondary)` would otherwise silently resolve to
 * transparent and leave `.tags-result` backgroundless.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import stylelint from "stylelint";

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const DECLARATION_RE = /(--[A-Za-z0-9_-]+)\s*:/g;
const VAR_REFERENCE_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;

let cachedDeclarations = null;

function declaredInSources() {
  if (cachedDeclarations) return cachedDeclarations;
  const declared = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".scss")) {
        for (const match of readFileSync(full, "utf8").matchAll(DECLARATION_RE)) {
          declared.add(match[1]);
        }
      }
    }
  };
  walk(SRC_DIR);
  cachedDeclarations = declared;
  return declared;
}

const ruleName = "adkm/no-undefined-custom-property";

const ruleFunction = (primaryOptions, secondaryOptions) => {
  const allowed = new Set(secondaryOptions?.allow ?? primaryOptions?.allow ?? []);

  return (root, result) => {
    const declared = new Set(declaredInSources());
    root.walkDecls((decl) => {
      if (decl.prop.startsWith("--")) declared.add(decl.prop);
    });

    root.walkDecls((decl) => {
      for (const match of String(decl.value).matchAll(VAR_REFERENCE_RE)) {
        const name = match[1];
        if (declared.has(name) || allowed.has(name)) continue;
        stylelint.utils.report({
          message: `Unexpected undefined custom property "${name}" (declare it in the palette or add it to the runtime allow-list).`,
          node: decl,
          result,
          ruleName,
        });
      }
    });
  };
};

ruleFunction.meta = {
  url: "https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/issues/373",
};

export default stylelint.createPlugin(ruleName, ruleFunction);
