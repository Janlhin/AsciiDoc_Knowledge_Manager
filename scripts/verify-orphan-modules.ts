/**
 * Orphan-module gate (issue #372).
 *
 * The full merge `b7940a4` left two App shell implementations in the tree: the
 * inline one in `src/app/App.tsx` that actually renders, and a set of modules
 * split out in `b9aee49` that nothing imported (`components/PaneTree.tsx`,
 * `components/VaultFlow.tsx`, `components/tabDrag.ts`). oxlint does not flag
 * unreferenced modules and no other gate walks the import graph, so the dead
 * copy sat in `src/` sharing 20+ `data-testid`s with the live one.
 *
 * This gate walks the *production* import graph from the HTML entry
 * (`index.html` -> `src/main.tsx`) across every `.ts` / `.tsx` module under
 * `src/` (declaration files excluded) and fails on any module that cannot be
 * reached. Edges are the specifiers extracted by `verify-import-boundaries.ts`:
 * static imports, `import type`, re-exports, dynamic `import()`, `require()`
 * and `new URL("./x.worker.ts", import.meta.url)` worker literals. Aliases
 * (`@core` / `@features` / `@app` / `@compat`) and relative specifiers are
 * resolved; extensionless specifiers try `.ts`, `.tsx`, `/index.ts` and
 * `/index.tsx`; `?raw`-style queries are stripped; stylesheets, assets and
 * declaration files are not modules.
 *
 * Modules that are intentionally kept although the production bundle does not
 * reach them must be listed in LEGACY_UNREACHABLE_ALLOWLIST with the reason.
 * The list is exact-path and meant to shrink, never grow: any new unreachable
 * module fails immediately. An allowlist entry that became reachable (or whose
 * file is gone) is reported as stale so it can be dropped.
 *
 * Tests and calibration scripts importing a module do NOT make it reachable:
 * a component that only tests can mount is exactly the residue this gate
 * exists to surface.
 *
 *   node scripts/verify-orphan-modules.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findSpecifiers } from "./verify-import-boundaries.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC_DIR = "src";

/** `index.html` loads this single module entry. */
export const ENTRY_MODULES: readonly string[] = ["src/main.tsx"];

/**
 * Exact repo-relative paths that the production entry cannot reach but that
 * are kept on purpose. Growth of this list is a code-review smell: prefer
 * wiring the module in or deleting it. Reasons reference the consumer.
 */
export const LEGACY_UNREACHABLE_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/app/Ribbon.tsx":
    "alternate shell ribbon mounted only by tests (tests/ribbon-toggle.test.tsx, tests/sidebar-panel-icon-svg.test.tsx); App.tsx renders its own inline ribbon — pre-existing, outside #372",
  "src/app/components/ShellChrome.tsx":
    "b9aee49 split remainder imported only by tests/sidebar-panel-icon-svg.test.tsx (#408 icon sanitization); out of #372 scope",
  "src/app/probeGate.ts":
    "pure #407 helper imported by tests/issue-407-probe-gate.test.ts; main.tsx inlines the same condition so Vite folds the probe branch",
  "src/core/audit/index.ts": "pre-existing unreferenced barrel; outside #372 scope",
  "src/core/usePrefersReducedMotion.ts":
    "pre-existing unused hook (docs/motion-tokens.adoc); outside #372 scope",
  "src/features/allproperties/index.ts": "pre-existing unreferenced barrel; outside #372 scope",
  "src/features/bookmarks/index.ts": "pre-existing unreferenced barrel; outside #372 scope",
  "src/features/graph/gpu/edgeStrip.ts":
    "T-063 pure helper exercised by tests/gpu-edge-strip.test.ts; renderer does not import it yet",
  "src/features/graph/gpu/entry.ts":
    "T-063 standalone-view helper exercised by tests/gpu-graph-entry.test.ts; the standalone view is not wired into the main bundle",
};

const MODULE_EXTENSIONS = [".ts", ".tsx"] as const;
const DECLARATION_SUFFIX = ".d.ts";
const ALIAS_PATTERN = /^@(core|features|app|compat)(?:\/(.*))?$/;
const ASSET_EXTENSIONS = new Set([
  ".css",
  ".scss",
  ".sass",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".json",
  ".wasm",
  ".txt",
  ".md",
  ".adoc",
  ".html",
  ".woff",
  ".woff2",
  ".ttf",
  ".mp3",
  ".wav",
]);

export interface SourceFile {
  /** Repo-relative POSIX path, e.g. `src/app/App.tsx`. */
  path: string;
  text: string;
}

export type ImportResolution =
  | { kind: "module"; path: string }
  /** Stylesheet, asset or declaration file: not part of the module graph. */
  | { kind: "non-module" }
  /** Bare package / protocol specifier. */
  | { kind: "external" }
  /** Local or aliased specifier that points at no known module or asset. */
  | { kind: "unresolved" };

export interface UnresolvedImport {
  file: string;
  specifier: string;
}

export interface ReachabilityOptions {
  entries?: readonly string[];
  allowlist?: Readonly<Record<string, string>>;
}

export interface ReachabilityReport {
  entries: string[];
  moduleCount: number;
  /** Sorted module paths reachable from `entries`. */
  reachable: string[];
  /** Sorted unreachable module paths that are covered by the allowlist. */
  allowlisted: string[];
  /** Allowlist entries that are no longer an unreachable module (drop them). */
  staleAllowlist: string[];
  /** Sorted unreachable module paths that are NOT allowlisted: gate failures. */
  orphans: string[];
  /** Local specifiers that resolve to nothing. */
  unresolvedImports: UnresolvedImport[];
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** Resolve one specifier against the module set (pure; no filesystem access). */
export function resolveImportSpecifier(
  importer: string,
  rawSpecifier: string,
  modules: ReadonlySet<string>,
): ImportResolution {
  const queryIndex = rawSpecifier.indexOf("?");
  const specifier = queryIndex >= 0 ? rawSpecifier.slice(0, queryIndex) : rawSpecifier;

  let base: string;
  const alias = ALIAS_PATTERN.exec(specifier);
  if (alias) {
    base = posix.join("src", alias[1] ?? "", alias[2] ?? "");
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    base = posix.normalize(posix.join(posix.dirname(importer), specifier));
  } else {
    return { kind: "external" };
  }

  // A declaration file is a type surface only; it never becomes a runtime edge.
  if (base.endsWith(DECLARATION_SUFFIX)) return { kind: "non-module" };

  const candidates: string[] = [];
  if (MODULE_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    candidates.push(base);
  } else {
    for (const ext of MODULE_EXTENSIONS) candidates.push(base + ext);
    for (const ext of MODULE_EXTENSIONS) candidates.push(posix.join(base, "index" + ext));
  }
  for (const candidate of candidates) {
    if (modules.has(candidate)) return { kind: "module", path: candidate };
  }

  if (base.endsWith(DECLARATION_SUFFIX) || ASSET_EXTENSIONS.has(extensionOf(base))) {
    return { kind: "non-module" };
  }
  return { kind: "unresolved" };
}

function isModulePath(path: string): boolean {
  return !path.endsWith(DECLARATION_SUFFIX) && MODULE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

/** Compute production reachability over an in-memory set of source files. */
export function analyzeReachability(
  sources: ReadonlyArray<SourceFile>,
  options: ReachabilityOptions = {},
): ReachabilityReport {
  const entries = [...(options.entries ?? ENTRY_MODULES)];
  const allowlist = options.allowlist ?? LEGACY_UNREACHABLE_ALLOWLIST;
  const modules = new Set(sources.filter((file) => isModulePath(file.path)).map((file) => file.path));

  const edges = new Map<string, string[]>();
  const unresolvedImports: UnresolvedImport[] = [];
  for (const file of sources) {
    if (!modules.has(file.path)) continue;
    const targets: string[] = [];
    for (const { value } of findSpecifiers(file.text)) {
      const resolution = resolveImportSpecifier(file.path, value, modules);
      if (resolution.kind === "module") targets.push(resolution.path);
      else if (resolution.kind === "unresolved") {
        unresolvedImports.push({ file: file.path, specifier: value });
      }
    }
    edges.set(file.path, targets);
  }

  const seen = new Set<string>();
  const queue = entries.filter((entry) => modules.has(entry));
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const target of edges.get(current) ?? []) {
      if (!seen.has(target)) queue.push(target);
    }
  }

  const all = [...modules].sort();
  const reachable = all.filter((path) => seen.has(path));
  const unreachable = all.filter((path) => !seen.has(path));
  const allowlisted = unreachable.filter((path) => Object.hasOwn(allowlist, path));
  const orphans = unreachable.filter((path) => !Object.hasOwn(allowlist, path));
  const staleAllowlist = Object.keys(allowlist)
    .filter((path) => seen.has(path) || !modules.has(path))
    .sort();

  return {
    entries,
    moduleCount: modules.size,
    reachable,
    allowlisted,
    staleAllowlist,
    orphans,
    unresolvedImports,
  };
}

function walkModules(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkModules(path, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

/** Read every `.ts` / `.tsx` file under `<root>/src`. */
export function collectSourceFiles(root: string = ROOT): SourceFile[] {
  return walkModules(join(root, SRC_DIR)).map((file) => ({
    path: relative(root, file).replace(/\\/g, "/"),
    text: readFileSync(file, "utf-8"),
  }));
}

/** Run the gate over the repository checked out at `root`. */
export function checkRepository(root: string = ROOT): ReachabilityReport {
  return analyzeReachability(collectSourceFiles(root));
}

function main(): void {
  const report = checkRepository();
  console.log(
    `orphan module check: ${report.moduleCount} modules, ${report.reachable.length} reachable from ` +
      `${report.entries.join(", ")}, ${report.allowlisted.length} allowlisted, ${report.orphans.length} orphan(s)`,
  );
  for (const entry of report.staleAllowlist) {
    console.log(`  NOTE allowlist entry is no longer an unreachable module: ${entry} (drop it)`);
  }
  let failed = false;
  for (const orphan of report.orphans) {
    failed = true;
    console.error(
      `  FAIL ${orphan} is not reachable from the production entry ` +
        `(wire it in, delete it, or allowlist it with a reason)`,
    );
  }
  for (const unresolved of report.unresolvedImports) {
    failed = true;
    console.error(
      `  FAIL ${unresolved.file} imports "${unresolved.specifier}" which matches no module or known asset`,
    );
  }
  if (failed) process.exit(1);
  console.log("OK: every module under src/ is reachable from the production entry or documented in the allowlist");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
