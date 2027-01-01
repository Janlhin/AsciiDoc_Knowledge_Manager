/**
 * Equivalent channel for the `type-coverage >= 99%` metric (issue #707).
 *
 * `type-coverage` measures the share of expressions whose type is not `any`.
 * TypeScript 7 no longer ships the JS compiler API (`typescript` exports only
 * `version`), so this repo enforces a stricter, zero-dependency static bound:
 *   - `npm run typecheck` (tsc --noEmit, strict + noUnusedLocals/Parameters), and
 *   - zero explicit `any` type keywords / `@ts-ignore` / `@ts-expect-error`
 *     in `src/` (comments and string/template literals are skipped).
 * It is a static source check, not a full expression-level inference audit;
 * the residual difference is documented in AGENTS.md ("类型覆盖率等价通道").
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");

export interface Violation {
  file: string;
  line: number;
  detail: string;
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Word tokens outside comments and string/template literals. */
function words(text: string): Array<{ word: string; line: number }> {
  const out: Array<{ word: string; line: number }> = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i++;
          break;
        }
        if (text[i] === "\n") line++;
        i++;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[\w$]/.test(text[i])) i++;
      out.push({ word: text.slice(start, i), line });
      continue;
    }
    i++;
  }
  return out;
}

export function scanSource(fullPath: string, repoRelative: string): Violation[] {
  const text = readFileSync(fullPath, "utf8");
  const violations: Violation[] = [];
  for (const tok of words(text)) {
    if (tok.word === "any") {
      violations.push({ file: repoRelative, line: tok.line, detail: "explicit `any` type" });
    }
  }
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const match = /@ts-(ignore|expect-error)\b/.exec(lines[idx]);
    if (match) {
      violations.push({
        file: repoRelative,
        line: idx + 1,
        detail: `@ts-${match[1]} directive`,
      });
    }
  }
  return violations;
}

export function main(): number {
  const files = collectFiles(SRC);
  const violations: Violation[] = [];
  for (const file of files) {
    violations.push(...scanSource(file, relative(ROOT, file).replace(/\\/g, "/")));
  }
  if (violations.length > 0) {
    console.error(`verify:no-any: ${violations.length} violation(s) in ${files.length} files`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} — ${v.detail}`);
    }
    return 1;
  }
  console.log(`OK: 0 explicit any / @ts-ignore / @ts-expect-error in ${files.length} src files`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
