/**
 * Guard the command registry against "fake completion" (gap audit §11):
 * a command must have a real id, a resolvable name, a callback, and no duplicate
 * registration. Pure text scan — no app boot, no DOM, no new dependency.
 *
 *   node scripts/verify-command-registry.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const I18N_DIR = join(SRC, "core", "i18n");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const files = walk(SRC);
const isI18n = (p: string) => p.replace(/\\/g, "/").includes("/core/i18n/");
const sources = files.filter((p) => !isI18n(p));

// ---- 1) command ids -------------------------------------------------------
// Literal ids are the baseline. Ids that come from a template literal or a
// constant array are resolved statically when every part is knowable (loop
// bindings such as `Array.from({ length: 8 }, (_, i) =>` plus constant
// arithmetic); whatever cannot be resolved is printed as UNCOVERED rather than
// silently skipped, so a growing blind spot stays visible.
const ID_SHAPE = /^[a-z][a-z0-9-]*:[a-zA-Z0-9:_-]+$/;

const idAt: Array<{ id: string; file: string; line: number }> = [];
const expanded: Array<{ id: string; file: string; line: number; expr: string }> = [];
const uncovered: Array<{ file: string; line: number; expr: string; reason: string }> = [];

/** Resolve `base`, `base + n`, `base - n` or `base * n` against a numeric env. */
function arith(expr: string, env: Map<string, number>): number | null {
  const m = /^\s*([A-Za-z_$][\w$]*)\s*(?:([+\-*])\s*(\d+))?\s*$/.exec(expr);
  if (!m) return null;
  const base = env.get(m[1]);
  if (base === undefined) return null;
  if (!m[2]) return base;
  const n = Number(m[3]);
  return m[2] === "+" ? base + n : m[2] === "-" ? base - n : base * n;
}

/**
 * Loop variable range for a line, from the nearest enclosing construct:
 * `Array.from({ length: N }, …)` or `for (let i = A; i < B; i++)`.
 */
function loopRange(lines: string[], at: number): Map<string, number[]> | null {
  for (let i = at; i >= 0 && at - i <= 60; i--) {
    const from = /Array\.from\(\s*\{\s*length:\s*(\d+)\s*\}/.exec(lines[i]);
    if (from) {
      const length = Number(from[1]);
      const cb = /\(\s*_\s*,\s*([A-Za-z_$][\w$]*)\s*\)/.exec(lines[i]);
      const name = cb?.[1] ?? "i";
      return new Map([[name, Array.from({ length }, (_, k) => k)]]);
    }
    const loop = /for\s*\(\s*(?:let|const|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(\d+)\s*;\s*\1\s*<\s*(\d+)\s*;\s*\1\+\+\s*\)/.exec(
      lines[i],
    );
    if (loop) {
      const start = Number(loop[2]);
      const end = Number(loop[3]);
      return new Map([[loop[1], Array.from({ length: Math.max(0, end - start) }, (_, k) => start + k)]]);
    }
  }
  return null;
}

/** Constant `const x = n;` / `const x = i + n;` bindings between `from` and `to`. */
function constEnv(lines: string[], from: number, to: number, env: Map<string, number[]>): void {
  for (let i = from; i < to; i++) {
    const m = /const\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/.exec(lines[i]);
    if (!m) continue;
    const values: number[] = [];
    let ok = true;
    for (const [name, range] of env) {
      for (const v of range) {
        const value = arith(m[2], new Map([[name, v]]));
        if (value === null) {
          ok = false;
          break;
        }
        values.push(value);
      }
      if (!ok) break;
    }
    if (ok && values.length > 0) env.set(m[1], values);
  }
}

/** Expand a template literal to ids, or explain why it cannot be expanded. */
function expandTemplate(
  body: string,
  lines: string[],
  at: number,
): { ids: string[] } | { reason: string } {
  const parts = body.split(/\$\{([^}]*)\}/);
  if (parts.length === 1) return { ids: [body] };
  const loop = loopRange(lines, at);
  if (!loop) return { reason: "no loop binding for the substitution" };
  const env = new Map(loop);
  const loopStart = Math.max(0, at - 60);
  constEnv(lines, loopStart, at, env);

  // parts = [static, expr, static, expr, …] — cartesian product over the exprs.
  let acc: string[] = [parts[0]];
  for (let i = 1; i < parts.length; i += 2) {
    const expr = parts[i];
    const nextText = parts[i + 1] ?? "";
    const values: string[] = [];
    for (const [name, range] of env) {
      for (const v of range) {
        const value = arith(expr, new Map([[name, v]]));
        if (value !== null) values.push(String(value));
      }
    }
    if (values.length === 0) return { reason: `cannot evaluate \${${expr.trim()}}` };
    acc = acc.flatMap((prefix) => values.map((v) => prefix + v + nextText));
  }
  return { ids: acc };
}

/** Resolve `id: someConst` from a module-level array of string literals. */
function constArrayIds(lines: string[], name: string): string[] | null {
  const re = new RegExp(`const\\s+${name}\\s*(?::[^=]+)?=\\s*\\[([^\\]]*)\\]`, "s");
  const text = lines.join("\n");
  const m = re.exec(text);
  if (!m) return null;
  return [...m[1].matchAll(/"([^"\\]+)"|'([^'\\]+)'/g)].map((s) => s[1] ?? s[2]);
}

/**
 * Is this line inside a command registration object? Command objects carry a
 * callback and/or a name; a template `id:` elsewhere (graph node ids, worker
 * message ids) is not a command and must not be reported as uncovered.
 */
function looksLikeCommand(lines: string[], at: number): boolean {
  const from = Math.max(0, at - 20);
  const to = Math.min(lines.length - 1, at + 20);
  for (let i = from; i <= to; i++) {
    if (/\b(callback|nameKey|name):/.test(lines[i])) return true;
  }
  return false;
}

for (const file of sources) {
  const text = readFileSync(file, "utf-8");
  const lines = text.split("\n");
  const rel = relative(ROOT, file);
  // Ranges of `commands.register(` object literals: an `id: <identifier>` is
  // only a command id inside one of these (elsewhere it is a type member or an
  // unrelated field, which is why the identifier form is scoped and the literal
  // forms are not).
  const chunks = [...text.matchAll(/commands\.register\(/g)].map((m) => ({
    start: m.index,
    end: m.index + 1600,
  }));
  let offset = 0;
  lines.forEach((line, i) => {
    const lineStart = offset;
    offset += line.length + 1;

    const literal = /id:\s*"([a-z][a-z0-9-]*:[a-zA-Z0-9:_-]+)"/.exec(line);
    if (literal) {
      idAt.push({ id: literal[1], file: rel, line: i + 1 });
      return;
    }

    const template = /id:\s*`([^`]*)`/.exec(line);
    if (template) {
      if (!looksLikeCommand(lines, i)) return;
      const expr = `id: \`${template[1]}\``;
      if (!template[1].includes("${")) {
        if (ID_SHAPE.test(template[1])) idAt.push({ id: template[1], file: rel, line: i + 1 });
        else uncovered.push({ file: rel, line: i + 1, expr, reason: "literal has the wrong shape" });
        return;
      }
      const result = expandTemplate(template[1], lines, i);
      if ("ids" in result) {
        for (const id of result.ids) {
          if (ID_SHAPE.test(id)) expanded.push({ id, file: rel, line: i + 1, expr });
          else uncovered.push({ file: rel, line: i + 1, expr, reason: "expanded id has the wrong shape" });
        }
      } else {
        uncovered.push({ file: rel, line: i + 1, expr, reason: result.reason });
      }
      return;
    }

    // `id: someIdentifier` — resolvable only when it names a constant array of
    // literal ids and the line really is a registration.
    const viaName = /id:\s*([A-Za-z_$][\w$]*)\s*[,}]/.exec(line);
    if (!viaName) return;
    if (!chunks.some((c) => lineStart >= c.start && lineStart <= c.end)) return;
    const ids = constArrayIds(lines, viaName[1]);
    const expr = `id: \`\${${viaName[1]}}\``;
    if (!ids) {
      uncovered.push({ file: rel, line: i + 1, expr, reason: "identifier is not a constant array" });
      return;
    }
    for (const id of ids) {
      if (ID_SHAPE.test(id)) expanded.push({ id, file: rel, line: i + 1, expr });
      else uncovered.push({ file: rel, line: i + 1, expr, reason: "array entry has the wrong shape" });
    }
  });
}

const byId = new Map<string, typeof idAt>();
for (const row of idAt) byId.set(row.id, [...(byId.get(row.id) ?? []), row]);
const duplicates = [...byId].filter(([, rows]) => rows.length > 1);

// Resolved dynamic ids take part in duplicate detection, so a template that
// collides with a literal (or with another template) is reported.
const dynamicById = new Map<string, string[]>();
for (const row of expanded) {
  dynamicById.set(row.id, [...(dynamicById.get(row.id) ?? []), `${row.file}:${row.line}`]);
}
const dynamicDuplicates = [...dynamicById].filter(([id, rows]) => rows.length > 1 || byId.has(id));


// ---- 2) i18n keys used by commands ---------------------------------------
const i18nText = files
  .filter(isI18n)
  .map((p) => readFileSync(p, "utf-8"))
  .join("\n");
const defined = new Set(
  [...i18nText.matchAll(/"([A-Za-z][A-Za-z0-9_.-]*\.[A-Za-z0-9_.-]+)":/g)].map(
    (m) => m[1],
  ),
);
const used = new Set<string>();
for (const file of sources) {
  const text = readFileSync(file, "utf-8");
  for (const m of text.matchAll(/nameKey:\s*"([^"]+)"/g)) used.add(m[1]);
  for (const m of text.matchAll(/name:\s*\(\)\s*=>\s*t\("([^"]+)"\)/g)) used.add(m[1]);
}
const missingI18n = [...used].filter((k) => !defined.has(k));

// ---- 3) registered commands must carry a callback -------------------------
// Direct registrations are checked by looking at the following ~25 lines.
const noCallback: string[] = [];
for (const file of sources) {
  const text = readFileSync(file, "utf-8");
  for (const m of text.matchAll(/commands\.register\(\{/g)) {
    const chunk = text.slice(m.index, m.index + 1400);
    const id = /id:\s*"([^"]+)"/.exec(chunk)?.[1] ?? "(unknown)";
    if (!/callback:/.test(chunk)) noCallback.push(id);
  }
}

// ---- report ---------------------------------------------------------------
const problems: string[] = [];
for (const [id, rows] of duplicates) {
  problems.push(
    `duplicate id ${id}: ${rows.map((r) => `${r.file}:${r.line}`).join(", ")}`,
  );
}
for (const [id, rows] of dynamicDuplicates) {
  problems.push(`resolved id collides: ${id}: ${rows.join(", ")}`);
}
for (const key of missingI18n.sort()) problems.push(`missing i18n key ${key}`);
for (const id of noCallback) problems.push(`no callback for ${id}`);

console.log(
  `command ids: ${byId.size} unique / ${idAt.length} literals | i18n keys used: ${used.size}`,
);
const dynamicUnique = new Set(expanded.map((r) => r.id));
console.log(
  `dynamic ids: ${dynamicUnique.size} resolved from expressions | uncovered: ${uncovered.length}`,
);
if (dynamicUnique.size > 0 && dynamicUnique.size <= 24) {
  console.log(`  resolved: ${[...dynamicUnique].sort().join(", ")}`);
}
for (const u of uncovered) {
  // Informational, not a failure: the id exists at runtime but its value is not
  // statically knowable here (manifest-derived prefixes, counters, callbacks).
  console.log(`  UNCOVERED ${u.file}:${u.line} ${u.expr} — ${u.reason}`);
}
if (problems.length > 0) {
  for (const p of problems) console.error("  FAIL", p);
  process.exit(1);
}
console.log("OK: no duplicate ids, all command names resolve, every registration has a callback");
