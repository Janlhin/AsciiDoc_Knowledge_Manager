/**
 * Import-direction boundary guard (issue #210).
 *
 * Enforces the layering that used to be convention-only, with a pure text
 * scan of `src/**\/*.{ts,tsx}` — no TS program, no DOM, no new dependency:
 *
 *  1. `src/core/**` must not import `src/features/**`, `src/app/**` or
 *     `src/compat/**` (via `@features` / `@app` / `@compat` aliases or
 *     relative paths).
 *  2. `src/features/<a>/**` must not import `src/features/<b>/**` (b != a).
 *  3. `src/compat/**` must not import `src/features/**` or `src/app/**`.
 *  4. `src/compat/obsidian/**` may only be referenced from the allow-list
 *     below (currently `src/app/App.tsx`, `src/app/AppContext.tsx`,
 *     `src/main.tsx`); internal references inside `compat/obsidian` are fine.
 *
 * Allowed downward edges (current architecture, encoded by omission above):
 * `src/app/**`, `src/main.tsx`, `src/plugins/**` -> features / core / compat;
 * `src/features/**` -> `@core/*` and `@app/*` (AppContext, icons).
 *
 * A small explicit allow-list grandfathers three cross-feature imports that
 * already exist on main (added with the context-menu / reader-TTS work before
 * this gate was introduced). They are exact importer + specifier pairs, so
 * any new violation still fails immediately.
 *
 *   node scripts/verify-import-boundaries.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");

/** Exact pre-existing cross-feature imports tolerated until extracted to a shared layer.
 *  Exemption reason / ref / deadline: docs/exemptions.adoc (#693). */
const LEGACY_CROSS_FEATURE_ALLOWLIST = new Set([
  "src/features/editor/EditorPane.tsx -> @features/contextmenu/ContextMenu",
  "src/features/editor/EditorPane.tsx -> @features/readerTts/ReaderTtsBar",
  "src/features/editor/EditorPane.tsx -> @features/readerTts/readerTtsEnabled",
]);

/** Upper layers permitted to reference `@compat/obsidian/**` (shell assembly only).
 *  Exemption reason / ref / deadline: docs/exemptions.adoc (#693). */
const OBSIDIAN_IMPORT_ALLOWLIST = new Set([
  "src/app/App.tsx",
  "src/app/AppContext.tsx",
  "src/main.tsx",
]);

interface Token {
  kind: "word" | "string" | "punct";
  value: string;
  line: number;
}

interface Specifier {
  value: string;
  line: number;
}

export interface Violation {
  file: string;
  line: number;
  specifier: string;
  rule: string;
}

const WORD_START = /[A-Za-z_$]/;
const WORD_CHAR = /[\w$]/;

/**
 * Minimal JS/TS lexer: comments, string/template contents and regex bodies are
 * skipped so prose mentioning `@features/...` never becomes a false positive.
 * String tokens keep their raw (still unescaped-safe for specifiers) body.
 */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  /** Stack of template literal frames: `null` = template body, object = `${...}` brace depth. */
  const templateStack: Array<null | { braceDepth: number }> = [];
  const inTemplateBody = (): boolean =>
    templateStack.length > 0 && templateStack[templateStack.length - 1] === null;

  const isRegexStart = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === "word") {
      return ["return", "throw", "case", "typeof", "instanceof", "in", "of", "yield", "await"].includes(
        prev.value,
      );
    }
    return prev.value === "(" || prev.value === "," || prev.value === "=" || prev.value === ":" ||
      prev.value === "[" || prev.value === "!" || prev.value === "?" || prev.value === "&" ||
      prev.value === "|" || prev.value === "{" || prev.value === ";" || prev.value === ">";
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (inTemplateBody()) {
      if (ch === "`") {
        templateStack.pop();
        tokens.push({ kind: "punct", value: "`", line });
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        templateStack.pop();
        templateStack.push({ braceDepth: 1 });
        tokens.push({ kind: "punct", value: "{", line });
        i += 2;
        continue;
      }
      if (ch === "\\") {
        if (next === "\n") line++;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") line++;
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === "/" && isRegexStart()) {
      i++;
      let inClass = false;
      while (i < n) {
        const c = text[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "\n") {
          line++;
          i++;
          break;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          break;
        }
        i++;
      }
      while (i < n && /[a-z]/i.test(text[i])) i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i + 1;
      const tokenLine = line;
      i++;
      while (i < n && text[i] !== quote) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === "\n") line++;
        i++;
      }
      tokens.push({ kind: "string", value: text.slice(start, i), line: tokenLine });
      i = Math.min(n, i + 1);
      continue;
    }
    if (ch === "`") {
      templateStack.push(null);
      tokens.push({ kind: "punct", value: "`", line });
      i++;
      continue;
    }
    if (WORD_START.test(ch)) {
      const start = i;
      while (i < n && WORD_CHAR.test(text[i])) i++;
      tokens.push({ kind: "word", value: text.slice(start, i), line });
      continue;
    }
    if (ch === "{" || ch === "}") {
      const top = templateStack[templateStack.length - 1];
      if (top !== null && top !== undefined) {
        if (ch === "{") top.braceDepth++;
        else if (top.braceDepth > 0) {
          top.braceDepth--;
          if (top.braceDepth === 0) {
            // Restore the enclosing template-body frame so prose after this
            // substitution stays lexed as template text, not plain code.
            templateStack.pop();
            templateStack.push(null);
          }
        }
      }
    }
    tokens.push({ kind: "punct", value: ch, line });
    i++;
  }
  return tokens;
}

/** Extract module specifiers from static/dynamic imports, re-exports, require and new URL. */
export function findSpecifiers(text: string): Specifier[] {
  const tokens = tokenize(text);
  const out: Specifier[] = [];
  const at = (k: number): Token | undefined => tokens[k];
  const isWord = (k: number, w: string): boolean => at(k)?.kind === "word" && at(k)?.value === w;
  const isPunct = (k: number, p: string): boolean => at(k)?.kind === "punct" && at(k)?.value === p;

  /** Find the `from "<specifier>"` tail of an import/export statement. */
  const fromSpecifier = (start: number): Specifier | undefined => {
    let depth = 0;
    for (let k = start + 1; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.kind === "punct") {
        if (t.value === "{") depth++;
        else if (t.value === "}") depth = Math.max(0, depth - 1);
        else if (depth === 0 && (t.value === ";" || t.value === "(")) return undefined;
        continue;
      }
      if (depth > 0) continue;
      if (t.kind === "word" && (t.value === "import" || t.value === "export")) return undefined;
      if (t.kind === "word" && t.value === "from" && at(k + 1)?.kind === "string") {
        return { value: tokens[k + 1].value, line: tokens[k + 1].line };
      }
    }
    return undefined;
  };

  for (let k = 0; k < tokens.length; k++) {
    if (isWord(k, "import")) {
      // `import.meta.url` is not an import statement.
      if (isPunct(k + 1, ".")) continue;
      if (at(k + 1)?.kind === "string") {
        out.push({ value: tokens[k + 1].value, line: tokens[k + 1].line });
        continue;
      }
      if (isPunct(k + 1, "(") && at(k + 2)?.kind === "string") {
        out.push({ value: tokens[k + 2].value, line: tokens[k + 2].line });
        continue;
      }
      const from = fromSpecifier(k);
      if (from) out.push(from);
      continue;
    }
    if (isWord(k, "export")) {
      const from = fromSpecifier(k);
      if (from) out.push(from);
      continue;
    }
    if (isWord(k, "require") && isPunct(k + 1, "(") && at(k + 2)?.kind === "string") {
      out.push({ value: tokens[k + 2].value, line: tokens[k + 2].line });
      continue;
    }
    if (
      isWord(k, "new") && isWord(k + 1, "URL") && isPunct(k + 2, "(") &&
      at(k + 3)?.kind === "string" && isPunct(k + 4, ",") && isWord(k + 5, "import")
    ) {
      // Worker/asset URL bound to the importing module, e.g. `new URL("./x.worker.ts", import.meta.url)`.
      out.push({ value: tokens[k + 3].value, line: tokens[k + 3].line });
    }
  }
  return out;
}

/** Resolve an alias or relative specifier to a repo-relative POSIX path, or null for external/alias-less paths. */
export function resolveSpecifier(importerPosix: string, specifier: string): string | null {
  const alias = /^@(core|features|app|compat)(?:\/(.*))?$/.exec(specifier);
  if (alias) {
    const rest = alias[2] ?? "";
    return posix.join("src", alias[1], rest);
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return posix.normalize(posix.join(posix.dirname(importerPosix), specifier));
  }
  return null;
}

const featureName = (p: string): string | null => {
  const m = /^src\/features\/([^/]+)/.exec(p);
  return m ? m[1] : null;
};

/** Check one resolved import edge against the layering rules. */
export function checkEdge(importerPosix: string, specifier: string, line: number): Violation[] {
  const target = resolveSpecifier(importerPosix, specifier);
  if (target === null || !target.startsWith("src/")) return [];

  const problems: Array<{ rule: string; allowed?: boolean }> = [];

  if (importerPosix.startsWith("src/core/")) {
    if (
      target.startsWith("src/features/") || target.startsWith("src/app/") ||
      target.startsWith("src/compat/")
    ) {
      problems.push({ rule: "core must not import features/app/compat" });
    }
  }

  const fromFeature = featureName(importerPosix);
  const toFeature = featureName(target);
  if (fromFeature !== null && toFeature !== null && fromFeature !== toFeature) {
    problems.push({
      rule: `features/${fromFeature} must not import features/${toFeature}`,
      allowed: LEGACY_CROSS_FEATURE_ALLOWLIST.has(`${importerPosix} -> ${specifier}`),
    });
  }

  if (importerPosix.startsWith("src/compat/")) {
    if (target.startsWith("src/features/") || target.startsWith("src/app/")) {
      problems.push({ rule: "compat must not import features/app" });
    }
  }

  if (
    target.startsWith("src/compat/obsidian/") &&
    !importerPosix.startsWith("src/compat/obsidian/") &&
    !OBSIDIAN_IMPORT_ALLOWLIST.has(importerPosix)
  ) {
    problems.push({ rule: "compat/obsidian is only importable from the upper-layer allow-list" });
  }

  return problems
    .filter((p) => !p.allowed)
    .map((p) => ({ file: importerPosix, line, specifier, rule: p.rule }));
}

/** Analyze a set of source files keyed by repo-relative POSIX path. */
export function checkSources(sources: ReadonlyArray<{ path: string; text: string }>): Violation[] {
  return sources.flatMap(({ path, text }) =>
    findSpecifiers(text).flatMap(({ value, line }) => checkEdge(path, value, line)),
  );
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

function main(): void {
  const files = walk(SRC);
  const violations = checkSources(
    files.map((file) => ({
      path: relative(ROOT, file).replace(/\\/g, "/"),
      text: readFileSync(file, "utf-8"),
    })),
  );
  console.log(`import boundary check: ${files.length} files, ${violations.length} violations`);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`  FAIL ${v.file}:${v.line} -> ${v.specifier} (${v.rule})`);
    }
    process.exit(1);
  }
  console.log("OK: import directions respect the layer boundaries");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
