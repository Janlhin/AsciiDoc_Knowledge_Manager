/**
 * Lightweight documentation link guard (issue #36).
 *
 * Checks only two link syntaxes, with no new dependencies:
 *   - Markdown inline links `[text](relative/path)` in *.md
 *   - AsciiDoc `xref:path.adoc[]` macros in *.adoc
 *
 * External URLs, pure anchors, attribute references (`{attr}`), and anything
 * inside fenced blocks / inline code / comments are ignored: those are
 * examples or prose, not navigable links. File targets are resolved relative
 * to the document that contains them, with URL escapes and `#fragment`
 * stripped. Missing files are reported with file:line and fail the build.
 *
 *   node scripts/verify-doc-links.ts
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  "out",
  "coverage",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(md|adoc)$/.test(name)) out.push(p);
  }
  return out;
}

/** Blank out non-link regions while preserving newlines for accurate line numbers. */
function maskCodeAndComments(text: string, adoc: boolean): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  let out = text
    .replace(/```[\s\S]*?```/g, blank)
    .replace(/~~~[\s\S]*?~~~/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/`[^`\n]*`/g, blank);
  if (adoc) {
    // AsciiDoc literal/verbatim regions are examples, not navigable links.
    out = out
      .replace(/^\.\.\.\.[^\n]*\n[\s\S]*?^\.\.\.\.[^\n]*/gm, blank)
      .replace(/\+[^\+\n]*\+/g, blank) // passthrough
      .split("\n")
      .map((line) => (/^[ \t]+\S/.test(line) ? line.replace(/\S/g, " ") : line))
      .join("\n");
  }
  return out;
}

const lineOf = (text: string, index: number): number =>
  text.slice(0, index).split("\n").length;

const targets = new Set<string>(); // dedupe repeated references to the same file
const problems: string[] = [];
let linkCount = 0;

function checkTarget(
  doc: string,
  masked: string,
  index: number,
  rawTarget: string,
): void {
  let target = rawTarget;
  // Strip fragment / query, then undo URL escaping (e.g. %20 for spaces).
  target = target.split(/[#?]/, 1)[0];
  if (!target) return;
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep the raw target; the existence check below will flag it if needed.
  }
  if (/^(https?:|mailto:|data:|ftp:)/i.test(target)) return;
  if (target.startsWith("{") || target.startsWith("#")) return;

  linkCount++;
  const key = `${doc}\0${target}`;
  if (targets.has(key)) return;
  targets.add(key);

  const resolved = resolve(dirname(doc), target);
  const exists = existsSync(resolved) || existsSync(`${resolved}.adoc`);
  if (!exists) {
    problems.push(
      `${relative(ROOT, doc).replace(/\\/g, "/")}:${lineOf(masked, index)}: ` +
        `dead link \`${rawTarget}\` -> ${relative(ROOT, resolved).replace(/\\/g, "/")}`,
    );
  }
}

const files = walk(ROOT);
for (const file of files) {
  const masked = maskCodeAndComments(
    readFileSync(file, "utf-8"),
    /\.adoc$/.test(file),
  );

  // Markdown inline links.
  if (/\.md$/.test(file)) {
    for (const m of masked.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      checkTarget(file, masked, m.index ?? 0, m[1]);
    }
  }

  // AsciiDoc xref macros. Only file-like targets matter; a bare
  // `xref:some-id[]` is an in-document anchor and must not be path-checked.
  if (/\.adoc$/.test(file)) {
    for (const m of masked.matchAll(/xref:([^\s\[\]]+)(?:\[[^\]]*\])?/g)) {
      const target = m[1];
      if (!target.includes("/") && !/\.(adoc|md)$/.test(target)) continue;
      checkTarget(file, masked, m.index ?? 0, target);
    }
  }
}

console.log(
  `doc links: ${linkCount} relative/xref targets checked across ${files.length} documents`,
);
if (problems.length > 0) {
  for (const p of problems) console.error("  FAIL", p);
  process.exit(1);
}
console.log("OK: no dead relative document links");
