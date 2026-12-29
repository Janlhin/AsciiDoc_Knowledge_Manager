/**
 * Coverage threshold ratchet guard (issue #208, "只升不降").
 *
 * `vite.config.ts` holds the active `test.coverage.thresholds` consumed by
 * `npm run test:coverage`. This script keeps an append-only history of floors
 * that must never be lowered: to tighten coverage, raise the values in
 * `vite.config.ts` and append a new entry to RATCHET_HISTORY with the new
 * floor (and the measured values in DECISIONS.adoc). Lowering either the
 * active thresholds or any historical floor fails `npm run verify`.
 *
 *   node scripts/verify-coverage-ratchet.ts
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export interface CoverageFloor {
  date: string;
  lines: number;
  statements: number;
  functions: number;
  branches: number;
}

export type Metric = "lines" | "statements" | "functions" | "branches";
export type Thresholds = Record<Metric, number>;

export const METRICS: readonly Metric[] = ["lines", "statements", "functions", "branches"];

/** Append-only ratchet floors — never edit an existing entry downward. */
export const RATCHET_HISTORY: readonly CoverageFloor[] = [
  // 2026-12-29: measured lines 37.41 / statements 35.71 / functions 29.70 /
  // branches 29.25 (v8, `npm run test:coverage`); floor = measured - ~2 (D-057).
  { date: "2026-12-29", lines: 35, statements: 33, functions: 27, branches: 27 },
];

/** Parse the four numeric thresholds from `vite.config.ts` (or a test fixture). */
export function parseThresholds(text: string): Thresholds | null {
  const block = /thresholds\s*:\s*\{([^}]*)\}/.exec(text)?.[1];
  if (block === undefined) return null;
  const out: Partial<Thresholds> = {};
  for (const metric of METRICS) {
    const re = new RegExp(`\\b${metric}\\s*:\\s*(\\d+(?:\\.\\d+)?)`, "m");
    const match = re.exec(block);
    if (match === null) return null;
    const value = Number(match[1]);
    if (!Number.isFinite(value)) return null;
    out[metric] = value;
  }
  return out as Thresholds;
}

/** Highest floor ever recorded for each metric. */
export function highestFloor(history: readonly CoverageFloor[]): Thresholds {
  const floor: Thresholds = { lines: 0, statements: 0, functions: 0, branches: 0 };
  for (const entry of history) {
    for (const metric of METRICS) floor[metric] = Math.max(floor[metric], entry[metric]);
  }
  return floor;
}

export function checkRatchet(
  current: Thresholds,
  history: readonly CoverageFloor[],
): string[] {
  const problems: string[] = [];
  let previous: CoverageFloor | undefined;
  for (const entry of history) {
    if (previous) {
      for (const metric of METRICS) {
        if (entry[metric] < previous[metric]) {
          problems.push(
            `ratchet history lowered ${metric} (${previous[metric]} -> ${entry[metric]}) on ${entry.date}`,
          );
        }
      }
    }
    previous = entry;
  }
  const floor = highestFloor(history);
  for (const metric of METRICS) {
    if (current[metric] < floor[metric]) {
      problems.push(`vite.config.ts ${metric} threshold ${current[metric]} < floor ${floor[metric]}`);
    }
  }
  return problems;
}

function main(): void {
  const text = readFileSync(join(ROOT, "vite.config.ts"), "utf-8");
  const current = parseThresholds(text);
  if (current === null) {
    console.error("FAIL could not parse test.coverage.thresholds in vite.config.ts");
    process.exit(1);
  }
  const floor = highestFloor(RATCHET_HISTORY);
  const problems = checkRatchet(current, RATCHET_HISTORY);
  console.log(
    `coverage ratchet: current ${METRICS.map((m) => current[m]).join("/")} | floor ${
      METRICS.map((m) => floor[m]).join("/")
    } | history ${RATCHET_HISTORY.length}`,
  );
  if (problems.length > 0) {
    for (const p of problems) console.error(`  FAIL ${p}`);
    process.exit(1);
  }
  console.log("OK: coverage thresholds never go down");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
