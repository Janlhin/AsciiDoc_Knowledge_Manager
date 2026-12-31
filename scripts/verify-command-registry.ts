/**
 * Guard the command registry against "fake completion" (gap audit §11):
 * a command must have a real id, a resolvable name, a callback, and no duplicate
 * registration. Pure text scan — no app boot, no DOM, no new dependency.
 *
 * Dynamic ids are reconciled in two tiers:
 *  - Expandable templates (loop-bound arithmetic, e.g. `app:go-to-tab-${n}`)
 *    are expanded statically and take part in duplicate detection directly.
 *  - Factory / prefix / counter templates whose value is not statically
 *    knowable (e.g. `${this.manifest.id}:${command.id}`,
 *    `${this.manifest.id}:settings:${++this._uiCounter}`) are recorded as
 *    declared families: the normalized pattern is checked for duplicate
 *    registration, and command families must carry a callback. Settings
 *    sections bind a `mount:` handler instead, so callback is N/A there.
 *
 *   node scripts/verify-command-registry.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

type WalkState = "normal" | "sq" | "dq" | "tpl" | "lc" | "bc";

interface ObjectRange {
  start: number;
  end: number;
  closed: boolean;
}

/**
 * Walk the object literal opened at `openBrace` (`{`), skipping quoted
 * strings, template literals (nested `${}` included) and line/block comments.
 * `visit` fires for every identifier token in normal (code) state; return
 * nothing. Returns the literal's text range (start inclusive, end exclusive).
 * `closed` is false when the source runs out before a matching `}` (truncated
 * file); callers then keep the old line-window fallback rather than silently
 * treating the object as callback-free.
 *
 * Bracket stack: the object's own `{`, nested opener brackets, and "SUB"
 * markers for each template `${ … }` substitution. A substitution close `}`
 * pops the SUB marker back to the template state, instead of being mistaken
 * for an object brace.
 */
function walkObject(
  text: string,
  openBrace: number,
  visit?: (word: string, at: number) => void,
): ObjectRange {
  let i = openBrace + 1;
  let state: WalkState = "normal";
  const stack: string[] = ["{"];
  while (i < text.length && stack.length > 0) {
    const ch = text[i];
    const next = text[i + 1];
    switch (state) {
      case "normal": {
        if (ch === "/" && next === "/") {
          state = "lc";
          i += 2;
          continue;
        }
        if (ch === "/" && next === "*") {
          state = "bc";
          i += 2;
          continue;
        }
        if (ch === "'") {
          state = "sq";
          i++;
          continue;
        }
        if (ch === '"') {
          state = "dq";
          i++;
          continue;
        }
        if (ch === "`") {
          state = "tpl";
          i++;
          continue;
        }
        if (ch === "{" || ch === "(" || ch === "[") {
          stack.push(ch);
          i++;
          continue;
        }
        if (ch === "}" || ch === ")" || ch === "]") {
          const top = stack.pop();
          if (top === "SUB") state = "tpl";
          i++;
          continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
          const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))?.[0] ?? "";
          visit?.(word, i);
          i += word.length;
          continue;
        }
        i++;
        continue;
      }
      case "sq":
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "'") {
          state = "normal";
          i++;
          continue;
        }
        i++;
        continue;
      case "dq":
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === '"') {
          state = "normal";
          i++;
          continue;
        }
        i++;
        continue;
      case "tpl":
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "`") {
          state = "normal";
          i++;
          continue;
        }
        if (ch === "$" && next === "{") {
          stack.push("SUB");
          state = "normal";
          i += 2;
          continue;
        }
        i++;
        continue;
      case "lc":
        if (ch === "\n") state = "normal";
        i++;
        continue;
      case "bc":
        if (ch === "*" && next === "/") {
          state = "normal";
          i += 2;
          continue;
        }
        i++;
        continue;
    }
  }
  return { start: openBrace, end: Math.min(i, text.length), closed: stack.length === 0 };
}

/** Balance the object literal opened at `openBrace`; see `walkObject`. */
function balanceObjectLiteral(text: string, openBrace: number): ObjectRange {
  return walkObject(text, openBrace);
}

/**
 * Does the object literal range declare a real `callback` property (key or
 * shorthand)? Occurrences inside strings, template literals and comments are
 * ignored, so a `callback:` that only shows up in a message or comment does
 * not count. Shorthand `callback` may be followed by `,`, `}` or whitespace
 * (including a newline) rather than `:`.
 */
function objectDeclaresCallback(text: string, range: ObjectRange): boolean {
  let found = false;
  walkObject(text, range.start, (word, at) => {
    if (found || word !== "callback") return;
    let j = at + word.length;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === ":" || text[j] === "," || text[j] === "}") found = true;
  });
  return found;
}

/** Byte offset of line `line` within `lines`. */
function lineOffset(lines: string[], line: number): number {
  let off = 0;
  for (let i = 0; i < line; i += 1) off += lines[i].length + 1;
  return off;
}

/**
 * Object literal enclosing byte offset `offset`: a `commands.register({…})`
 * object if the offset sits in one, otherwise the nearest plain object
 * literal opening brace before it. Returns null when no balanced object can
 * be located; the caller then keeps the line-window fallback.
 */
function enclosingObjectRange(text: string, offset: number): ObjectRange | null {
  for (const m of text.matchAll(/commands\.register\(\{/g)) {
    const open = m.index + "commands.register(".length;
    const range = balanceObjectLiteral(text, open);
    if (offset >= range.start && offset < range.end) return range;
  }
  let open = -1;
  for (let i = offset - 1; i >= 0; i--) {
    if (text[i] === "{") {
      open = i;
      break;
    }
  }
  if (open === -1) return null;
  const range = balanceObjectLiteral(text, open);
  return offset >= range.start && offset < range.end ? range : null;
}

const files = walk(SRC);
const isI18n = (p: string) => p.replace(/\\/g, "/").includes("/core/i18n/");
const sources = files.filter((p) => !isI18n(p));

// ---- 1) command ids -------------------------------------------------------
// Literal ids are the baseline. Ids that come from a template literal or a
// constant array are resolved statically when every part is knowable (loop
// bindings such as `Array.from({ length: 8 }, (_, i) =>` plus constant
// arithmetic); templates that cannot be expanded are recorded as declared
// families (see header), and whatever still cannot be classified is printed
// as UNCOVERED rather than silently skipped, so a growing blind spot stays
// visible.
const ID_SHAPE = /^[a-z][a-z0-9-]*:[a-zA-Z0-9:_-]+$/;

const idAt: Array<{ id: string; file: string; line: number }> = [];
const expanded: Array<{ id: string; file: string; line: number; expr: string }> = [];
const uncovered: Array<{ file: string; line: number; expr: string; reason: string }> = [];

type FamilyKind = "external-plugin-command" | "settings-section" | "factory";
interface DynamicFamily {
  pattern: string;
  file: string;
  line: number;
  expr: string;
  kind: FamilyKind;
  hasCallback: boolean;
}
const families: DynamicFamily[] = [];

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

/**
 * Normalize a template substitution to a stable family slot. Counter,
 * manifest-prefix and command-id slots are named; anything else gets an
 * opaque expr slot so two factories sharing the same shape collide on purpose.
 */
function normalizeSlot(expr: string): string {
  const e = expr.trim();
  if (/^\+\+[A-Za-z_$][\w$.]*$/.test(e)) return "<counter>";
  if (/^this\.manifest\.id$/.test(e)) return "<manifest-id>";
  if (/^command\.id$/.test(e)) return "<command-id>";
  const base = e.replace(/^this\./, "").replace(/[^\w$]/g, "_");
  return `<expr:${base}>`;
}

/** Declared family pattern for a non-expandable template id. */
function familyPattern(body: string): string {
  return body.replace(/\$\{([^}]*)\}/g, (_m, slot: string) => normalizeSlot(slot));
}

function familyKind(body: string): FamilyKind {
  if (body.includes("settings:")) return "settings-section";
  if (body.includes("manifest.id")) return "external-plugin-command";
  return "factory";
}

/** Does the registration object near `at` declare a callback (incl. shorthand)? */
function registrationHasCallback(text: string, lines: string[], at: number): boolean {
  const range = enclosingObjectRange(text, lineOffset(lines, at));
  if (range && range.closed) return objectDeclaresCallback(text, range);
  // Fallback (truncated source / unbalanced literal): keep the old ±15 line
  // window instead of silently skipping the callback check.
  const from = Math.max(0, at - 15);
  const to = Math.min(lines.length - 1, at + 15);
  for (let i = from; i <= to; i += 1) {
    if (/\bcallback\s*[:,}\n]/.test(lines[i])) return true;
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
  const chunks = [...text.matchAll(/commands\.register\(\{/g)].map((m) =>
    balanceObjectLiteral(text, m.index + "commands.register(".length));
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
        // Not statically expandable: register as a declared family so the
        // pattern still takes part in duplicate/callback reconciliation.
        families.push({
          pattern: familyPattern(template[1]),
          file: rel,
          line: i + 1,
          expr,
          kind: familyKind(template[1]),
          hasCallback: registrationHasCallback(text, lines, i),
        });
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
// External-plugin and settings-section families carry plugin-provided display
// names rather than i18n keys, so no i18n check applies to those families.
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
// Each registration object is delimited by brace balancing (strings, template
// literals and comments skipped); a chunk whose object cannot be closed
// (truncated source) falls back to the old 1400-char slice rather than being
// silently skipped. Non-literal ids (templates / factory objects) are
// reconciled by the expanded and family checks above, so a chunk without a
// literal id is skipped here.
const noCallback: string[] = [];
for (const file of sources) {
  const text = readFileSync(file, "utf-8");
  for (const m of text.matchAll(/commands\.register\(\{/g)) {
    const open = m.index + "commands.register(".length;
    const range = balanceObjectLiteral(text, open);
    const chunk = range.closed
      ? text.slice(range.start + 1, range.end - 1)
      : text.slice(m.index, m.index + 1400);
    const literalId = /id:\s*"([^"]+)"/.exec(chunk)?.[1];
    if (literalId == null) continue;
    const hasCallback = range.closed
      ? objectDeclaresCallback(text, range)
      : /\bcallback\s*[:,}\n]/.test(chunk);
    if (!hasCallback) noCallback.push(literalId);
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
// Declared families: duplicate patterns collide; command families must carry a
// callback. Settings sections bind a `mount:` handler instead, so callback is
// N/A there.
const familyByPattern = new Map<string, DynamicFamily[]>();
for (const f of families) {
  familyByPattern.set(f.pattern, [...(familyByPattern.get(f.pattern) ?? []), f]);
}
for (const [pattern, rows] of familyByPattern) {
  if (rows.length > 1) {
    problems.push(
      `duplicate dynamic family ${pattern}: ${rows.map((r) => `${r.file}:${r.line}`).join(", ")}`,
    );
  }
}
for (const f of families) {
  if (f.kind !== "settings-section" && !f.hasCallback) {
    problems.push(`factory command without callback: ${f.file}:${f.line} ${f.expr}`);
  }
}
for (const key of missingI18n.sort()) problems.push(`missing i18n key ${key}`);
for (const id of noCallback) problems.push(`no callback for ${id}`);

console.log(
  `command ids: ${byId.size} unique / ${idAt.length} literals | i18n keys used: ${used.size}`,
);
const dynamicUnique = new Set(expanded.map((r) => r.id));
console.log(
  `dynamic ids: ${dynamicUnique.size} resolved from expressions | declared families: ${families.length} | uncovered: ${uncovered.length}`,
);
if (dynamicUnique.size > 0 && dynamicUnique.size <= 24) {
  console.log(`  resolved: ${[...dynamicUnique].sort().join(", ")}`);
}
if (families.length > 0 && families.length <= 24) {
  for (const f of [...families].sort((a, b) => a.pattern.localeCompare(b.pattern))) {
    console.log(`  family: ${f.pattern} (${f.kind}) @ ${f.file}:${f.line}`);
  }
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
