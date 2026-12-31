/**
 * #407 — E2E probe gate regression guard.
 *
 * Production bundles must not expose `window.geode` or any of the 90
 * `window.__geode*` hooks: they let arbitrary renderer scripts bypass UI
 * confirmations and write directly to disk. The hooks are only for dev-server
 * E2E, or an explicitly flagged release build used by the CDP perf harness.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { shouldEnableProbes } from "@app/probeGate";

const MAIN_SOURCE = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
const START = "// #407: probe gate START";
const END = "// #407: probe gate END";

/** Return the source span covered by the gated probe block in main.tsx. */
function probeGateRange(source: string): { start: number; end: number } | null {
  const start = source.indexOf(START);
  const end = source.indexOf(END);
  if (start < 0 || end < start) return null;
  const between = source.slice(start, end);
  if (!between.includes('if (import.meta.env.DEV === true || import.meta.env.VITE_ENABLE_PROBES === "1") {')) {
    return null;
  }
  return { start, end: end + END.length };
}

/** Strip comments so prose mentions cannot trip a source guard. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

describe("#407 probe gate", () => {
  it("enables probes only in dev or with an explicit VITE_ENABLE_PROBES=1 opt-in", () => {
    expect(shouldEnableProbes({ DEV: true })).toBe(true);
    expect(shouldEnableProbes({ DEV: false })).toBe(false);
    expect(shouldEnableProbes({ DEV: false, VITE_ENABLE_PROBES: "1" })).toBe(true);
    expect(shouldEnableProbes({ DEV: false, VITE_ENABLE_PROBES: "true" })).toBe(false);
    expect(shouldEnableProbes({ DEV: false, VITE_ENABLE_PROBES: "0" })).toBe(false);
    expect(shouldEnableProbes({})).toBe(false);
  });

  it("gates window.geode and every __geode* probe assignment in main.tsx", () => {
    const range = probeGateRange(MAIN_SOURCE);
    expect(range, "main.tsx must gate probe installation with the inline import.meta.env flag").not.toBeNull();
    if (range === null) return;

    const outside = stripComments(MAIN_SOURCE.slice(0, range.start) + MAIN_SOURCE.slice(range.end));
    expect(outside).not.toMatch(/\.__geode[A-Za-z0-9_]*\s*=/);
    expect(outside).not.toMatch(/\)\.geode\s*=/);
    expect(outside).not.toMatch(/installSearchProbe\s*\(/);
    // Real app initialization must survive when probes are off.
    expect(outside).toContain("applyAppearanceSettings();");
  });

  it("still installs the full set of 90 named __geode* probes inside the gate", () => {
    const range = probeGateRange(MAIN_SOURCE);
    expect(range).not.toBeNull();
    if (range === null) return;
    const gated = MAIN_SOURCE.slice(range.start, range.end);
    const unique = new Set(gated.match(/__geode[A-Za-z0-9_]*/g) ?? []);
    expect(unique.size).toBeGreaterThanOrEqual(90);
    for (const name of [
      "__geodeRename",
      "__geodeMerge",
      "__geodeExplorerMove",
      "__geodeBackup",
      "__geodeCreateNewNote",
    ]) {
      expect(gated, name).toContain(name);
    }
    expect(gated).toContain(".geode = {");
  });
});
