/**
 * SemVer 2.0.0 + version/tag consistency gate (issue #712).
 *
 * Validates the SemVer regex for the three version declarations
 * (package.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml), checks
 * they agree, and — once version tags exist — checks that the highest `vX.Y.Z`
 * tag equals the declared version. With zero tags the check reports a NOTE
 * (the first tag must be created by the maintainer after the release PR),
 * because silently claiming "tag consistency" without any tag is misleading.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function readAt(rel: string): string {
  return readFileSync(`${ROOT}/${rel}`, "utf8");
}

function parseJsonVersion(rel: string): string {
  const data = JSON.parse(readAt(rel)) as { version?: unknown };
  if (typeof data.version !== "string") throw new Error(`${rel}: missing string "version"`);
  return data.version;
}

function parseCargoVersion(rel: string): string {
  const text = readAt(rel);
  const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(text);
  if (!match) throw new Error(`${rel}: missing [package] version`);
  return match[1];
}

function listTags(): string[] {
  try {
    const out = execFileSync("git", ["tag", "--list", "v*"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

export function main(): number {
  const versions: Record<string, string> = {
    "package.json": parseJsonVersion("package.json"),
    "src-tauri/tauri.conf.json": parseJsonVersion("src-tauri/tauri.conf.json"),
    "src-tauri/Cargo.toml": parseCargoVersion("src-tauri/Cargo.toml"),
  };
  const errors: string[] = [];
  for (const [file, value] of Object.entries(versions)) {
    if (!SEMVER.test(value)) errors.push(`${file}: "${value}" is not SemVer 2.0.0`);
  }
  const unique = new Set(Object.values(versions));
  if (unique.size !== 1) {
    errors.push(`version mismatch: ${Object.entries(versions).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (errors.length > 0) {
    console.error(`verify:semver: ${errors.length} violation(s)`);
    for (const e of errors) console.error(`  ${e}`);
    return 1;
  }
  const version = versions["package.json"];
  const tags = listTags().filter((t) => SEMVER.test(t.slice(1)));
  if (tags.length === 0) {
    console.log(`verify:semver: OK (${version} SemVer 2.0.0, 3 declarations agree); NOTE: no v* tag yet — create v${version} with the release`);
    return 0;
  }
  const parseSemver = (v: string) => v.split(/[-+]/, 1)[0].split(".").map(Number);
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };
  const highest = tags.reduce((best, t) => (cmp(parseSemver(t.slice(1)), parseSemver(best.slice(1))) > 0 ? t : best), tags[0]);
  if (highest.slice(1) !== version) {
    console.error(`verify:semver: tag ${highest} != package.json version ${version}`);
    return 1;
  }
  console.log(`verify:semver: OK (${version} SemVer 2.0.0, 3 declarations agree, tag ${highest} matches)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
