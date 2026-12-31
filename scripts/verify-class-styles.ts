/**
 * Static className / stylesheet definition gate (issue #370).
 *
 * The integration merge b7940a4 kept the bundle/profile JSX in
 * `PluginsSections.tsx` but deleted all 8 `.settings-bundle-*` rules from
 * `settings.scss`, leaving the settings UI unstyled while every existing gate
 * stayed green. This guard scans static `className` literals in `src/**\/*.tsx`
 * and resolves class definitions in `src/**\/*.scss` (including `&-` BEM
 * nesting and comma-separated selector lists).
 *
 * Scope: the 7 bundle/profile classes tracked below are hard assertions so
 * this issue's regression cannot recur. Historically unstyled classes from
 * other features are reported as an informational count instead of failing
 * the build, so enabling this gate does not break unrelated work.
 *
 *   node scripts/verify-class-styles.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Bundle/profile classes whose JSX was merged in b7940a4 without its SCSS. */
export const TRACKED_CLASSES = [
  "settings-bundle-header",
  "settings-bundle-title",
  "settings-bundle-meta",
  "settings-bundle-panel",
  "settings-bundle-row",
  "settings-bundle-label",
  "settings-bundle-choice",
] as const;

export interface ClassStyleAudit {
  tsxFiles: number;
  scssFiles: number;
  usedClasses: string[];
  definedClasses: string[];
  unstyledClasses: string[];
  missingTracked: string[];
}

/** Remove block and line comments before scanning selectors / JSX attributes. */
export function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/** Extract static (non-template) `className` literal tokens from TSX source. */
export function findStaticClassNames(text: string): string[] {
  const clean = stripComments(text);
  const found = new Set<string>();
  const re = /\bclassName\s*=\s*(?:"([^"]*)"|\{\s*"([^"]*)"\s*\})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean)) !== null) {
    for (const token of (match[1] ?? match[2] ?? "").split(/\s+/)) {
      if (/^[A-Za-z_][\w-]*$/.test(token)) found.add(token);
    }
  }
  return [...found].sort();
}

function addClassTokens(selector: string, out: Set<string>): void {
  for (const m of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) out.add(m[1]);
}

/**
 * Expand SCSS nesting and collect every `.class` token defined by the sources.
 * `&-row` under `.settings-bundle-panel` resolves to `.settings-bundle-panel-row`;
 * at-rules (`@media`, `@supports`) keep the enclosing selector stack intact.
 */
export function collectDefinedClasses(scssSources: ReadonlyArray<string>): Set<string> {
  const defined = new Set<string>();
  for (const raw of scssSources) {
    const source = stripComments(raw);
    const stack: string[] = [""];
    let buffer = "";
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === "{") {
        const selector = buffer.trim();
        buffer = "";
        const parent = stack[stack.length - 1] ?? "";
        if (selector.startsWith("@")) {
          stack.push(parent);
          continue;
        }
        const expanded = selector.split(",").map((part) => {
          const trimmed = part.trim();
          if (!trimmed) return "";
          return trimmed.includes("&")
            ? trimmed.replace(/&/g, parent)
            : parent ? `${parent} ${trimmed}` : trimmed;
        }).join(",");
        addClassTokens(expanded, defined);
        stack.push(expanded);
      } else if (ch === "}") {
        buffer = "";
        if (stack.length > 1) stack.pop();
      } else if (ch === ";") {
        buffer = "";
      } else {
        buffer += ch;
      }
    }
  }
  return defined;
}

/** Audit static TSX class literals against SCSS definitions. */
export function auditClassStyles(
  tsxSources: ReadonlyArray<{ path: string; text: string }>,
  scssSources: ReadonlyArray<string>,
): ClassStyleAudit {
  const used = new Set<string>();
  for (const { text } of tsxSources) {
    for (const token of findStaticClassNames(text)) used.add(token);
  }
  const defined = collectDefinedClasses(scssSources);
  const usedClasses = [...used].sort();
  return {
    tsxFiles: tsxSources.length,
    scssFiles: scssSources.length,
    usedClasses,
    definedClasses: [...defined].sort(),
    unstyledClasses: usedClasses.filter((c) => !defined.has(c)),
    missingTracked: TRACKED_CLASSES.filter((c) => !defined.has(c)),
  };
}

function walk(dir: string, pattern: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, pattern, out);
    else if (pattern.test(name)) out.push(full);
  }
  return out;
}

function main(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const src = join(root, "src");
  const tsxFiles = walk(src, /\.tsx$/);
  const scssFiles = walk(src, /\.scss$/);
  const audit = auditClassStyles(
    tsxFiles.map((file) => ({
      path: relative(root, file).replace(/\\/g, "/"),
      text: readFileSync(file, "utf-8"),
    })),
    scssFiles.map((file) => readFileSync(file, "utf-8")),
  );
  const untracked = audit.unstyledClasses.filter(
    (c) => !(TRACKED_CLASSES as readonly string[]).includes(c),
  );
  console.log(
    `class style check: ${audit.tsxFiles} tsx, ${audit.scssFiles} scss, ` +
      `${audit.usedClasses.length} static classes, ${audit.definedClasses.length} defined classes, ` +
      `${untracked.length} untracked unstyled (informational)`,
  );
  if (audit.missingTracked.length > 0) {
    for (const name of audit.missingTracked) {
      console.error(`  FAIL .${name} used in TSX but not defined in SCSS`);
    }
    process.exit(1);
  }
  console.log(`OK: all ${TRACKED_CLASSES.length} tracked bundle classes have SCSS definitions`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
