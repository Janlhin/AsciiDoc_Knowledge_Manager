/**
 * Regression tests for the orphan-module gate (#372).
 *
 * Pure-function cases build a tiny synthetic module graph; the repository
 * invariant at the bottom runs the gate over the real `src/` tree so the dead
 * copies left over from the full merge cannot silently come back.
 */
import { describe, expect, it } from "vitest";
import {
  ENTRY_MODULES,
  LEGACY_UNREACHABLE_ALLOWLIST,
  analyzeReachability,
  checkRepository,
  collectSourceFiles,
  resolveImportSpecifier,
  type SourceFile,
} from "../scripts/verify-orphan-modules.ts";

function source(path: string, ...lines: string[]): SourceFile {
  return { path, text: lines.join("\n") };
}

function moduleSet(...paths: string[]): ReadonlySet<string> {
  return new Set(paths);
}

describe("orphan module gate (#372) — specifier resolution", () => {
  const modules = moduleSet(
    "src/main.tsx",
    "src/app/App.tsx",
    "src/core/store.ts",
    "src/features/graph/gpu/layout/index.ts",
    "src/core/types.d.ts",
  );

  it("resolves relative and aliased modules, including extensionless and index forms", () => {
    expect(resolveImportSpecifier("src/main.tsx", "@app/App", modules)).toEqual({
      kind: "module",
      path: "src/app/App.tsx",
    });
    expect(resolveImportSpecifier("src/app/App.tsx", "../core/store", modules)).toEqual({
      kind: "module",
      path: "src/core/store.ts",
    });
    expect(resolveImportSpecifier("src/features/graph/gpu/x.ts", "./layout", modules)).toEqual({
      kind: "module",
      path: "src/features/graph/gpu/layout/index.ts",
    });
    expect(resolveImportSpecifier("src/main.tsx", "@core/store.ts", modules)).toEqual({
      kind: "module",
      path: "src/core/store.ts",
    });
  });

  it("strips bundler queries and ignores stylesheets, assets and declarations", () => {
    expect(resolveImportSpecifier("src/app/theme.ts", "./theme-bridge.scss?raw", modules)).toEqual({
      kind: "non-module",
    });
    expect(resolveImportSpecifier("src/main.tsx", "./styles/app.scss", modules)).toEqual({
      kind: "non-module",
    });
    expect(resolveImportSpecifier("src/main.tsx", "./icon.svg?url", modules)).toEqual({
      kind: "non-module",
    });
    expect(resolveImportSpecifier("src/main.tsx", "@core/types.d.ts", modules)).toEqual({
      kind: "non-module",
    });
  });

  it("treats bare packages as external and dangling local paths as unresolved", () => {
    expect(resolveImportSpecifier("src/main.tsx", "react", modules)).toEqual({ kind: "external" });
    expect(resolveImportSpecifier("src/main.tsx", "@tauri-apps/api/core", modules)).toEqual({
      kind: "external",
    });
    expect(resolveImportSpecifier("src/main.tsx", "./missing", modules)).toEqual({
      kind: "unresolved",
    });
    expect(resolveImportSpecifier("src/main.tsx", "@core/typo", modules)).toEqual({
      kind: "unresolved",
    });
  });
});

describe("orphan module gate (#372) — reachability", () => {
  it("keeps everything reachable through static, dynamic and worker imports", () => {
    const report = analyzeReachability([
      source(
        "src/main.tsx",
        'import { App } from "@app/App";',
        'const lazy = () => import("./lazy");',
        'const worker = new Worker(new URL("./jobs/run.worker.ts", import.meta.url), { type: "module" });',
        'import "./styles/app.scss";',
      ),
      source("src/app/App.tsx", 'import { store } from "../core/store";', "export function App() { return store; }"),
      source("src/core/store.ts", "export const store = 1;"),
      source("src/lazy.ts", "export const lazy = 1;"),
      source("src/jobs/run.worker.ts", "export {};"),
      source("src/dead.ts", "export const dead = 1;"),
    ]);

    expect(report.reachable).toEqual([
      "src/app/App.tsx",
      "src/core/store.ts",
      "src/jobs/run.worker.ts",
      "src/lazy.ts",
      "src/main.tsx",
    ]);
    expect(report.orphans).toEqual(["src/dead.ts"]);
    expect(report.allowlisted).toEqual([]);
    expect(report.unresolvedImports).toEqual([]);
  });

  it("handles import cycles and type-only edges without hanging or false orphans", () => {
    const report = analyzeReachability([
      source("src/main.tsx", 'import { a } from "./a";', "export const entry = a;"),
      source("src/a.ts", 'import { b } from "./b";', 'import type { Shape } from "./shape";', "export const a = b;"),
      source("src/b.ts", 'import { a } from "./a";', "export const b = 2; export type B = typeof a;"),
      source("src/shape.ts", "export interface Shape { x: number }"),
    ]);

    expect(report.orphans).toEqual([]);
    expect(report.reachable).toEqual(["src/a.ts", "src/b.ts", "src/main.tsx", "src/shape.ts"]);
  });

  it("grandfathers exact allowlist paths and flags stale allowlist entries", () => {
    const report = analyzeReachability(
      [
        source("src/main.tsx", 'import { a } from "./a";', "export const entry = a;"),
        source("src/a.ts", "export const a = 1;"),
        source("src/legacy.ts", "export const legacy = 1;"),
      ],
      { allowlist: { "src/legacy.ts": "kept for #000 test", "src/a.ts": "now reachable", "src/gone.ts": "deleted" } },
    );

    expect(report.orphans).toEqual([]);
    expect(report.allowlisted).toEqual(["src/legacy.ts"]);
    expect(report.staleAllowlist).toEqual(["src/a.ts", "src/gone.ts"]);
  });

  it("reports dangling local specifiers with their importer", () => {
    const report = analyzeReachability([
      source("src/main.tsx", 'import { gone } from "./gone";', "export const entry = gone;"),
    ]);

    expect(report.unresolvedImports).toEqual([{ file: "src/main.tsx", specifier: "./gone" }]);
  });
});

describe("orphan module gate (#372) — repository invariant", () => {
  it("drops the duplicate shell split left over from the full merge", () => {
    const paths = collectSourceFiles().map((file) => file.path);
    expect(paths).not.toContain("src/app/components/PaneTree.tsx");
    expect(paths).not.toContain("src/app/components/VaultFlow.tsx");
    expect(paths).not.toContain("src/app/components/tabDrag.ts");
  });

  it("reports no orphan module outside the documented allowlist", () => {
    const report = checkRepository();

    expect(report.entries).toEqual([...ENTRY_MODULES]);
    expect(report.unresolvedImports).toEqual([]);
    expect(report.orphans).toEqual([]);
    expect(report.staleAllowlist).toEqual([]);
    expect(report.reachable).toContain("src/main.tsx");
    expect(report.reachable).toContain("src/app/App.tsx");
    expect(report.allowlisted).toEqual(Object.keys(LEGACY_UNREACHABLE_ALLOWLIST).sort());
  });

  it("requires every allowlist entry to explain why the module is kept", () => {
    for (const [path, reason] of Object.entries(LEGACY_UNREACHABLE_ALLOWLIST)) {
      expect(path.startsWith("src/"), `${path} must be a src/ path`).toBe(true);
      expect(reason.trim().length, `${path} needs a reason`).toBeGreaterThan(10);
    }
  });
});
