import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface FixtureFile {
  path: string;
  content: string;
}

/**
 * Run the registry scanner against a throwaway checkout that carries only the
 * given source files. Mirrors the repo layout enough for the script's
 * REPO_ROOT / src / i18n resolution to work.
 */
function runRegistryCheck(files: FixtureFile[]) {
  const fixture = mkdtempSync(join(tmpdir(), "adkm command path "));
  // Safety guard: refuse to clean anything outside the OS temp dir. Kept
  // outside `finally` so a guard throw never masks an in-flight test failure
  // (no-control-regex-style unsafe-finally rule).
  if (dirname(resolve(fixture)) !== resolve(tmpdir())) throw new Error("Unexpected fixture cleanup path");
  try {
    mkdirSync(join(fixture, "scripts"));
    mkdirSync(join(fixture, "src", "core", "i18n"), { recursive: true });
    writeFileSync(join(fixture, "package.json"), '{"type":"module"}\n');
    for (const f of files) {
      writeFileSync(join(fixture, f.path), f.content);
    }
    const script = join(fixture, "scripts", "verify-command-registry.ts");
    copyFileSync(fileURLToPath(new URL("../scripts/verify-command-registry.ts", import.meta.url)), script);
    return spawnSync(process.execPath, [script], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 10000,
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const I18N = 'export const en = { "cmd.open": "Open", "cmd.goToTab": "Go to tab" };\n';

describe("command registry verification", () => {
  it("resolves a path containing spaces regardless of checkout location", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'commands.register({',
          '  id: "fixture:open",',
          '  name: () => t("cmd.open"),',
          '  callback: () => {},',
          '});',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("command ids: 1 unique / 1 literals | i18n keys used: 1");
  });

  it("reports a duplicate literal id and exits non-zero", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'commands.register({',
          '  id: "fixture:open",',
          '  name: () => t("cmd.open"),',
          '  callback: () => {},',
          '});',
          'commands.register({',
          '  id: "fixture:open",',
          '  name: () => t("cmd.open"),',
          '  callback: () => {},',
          '});',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain("duplicate id fixture:open");
  });

  it("reports a registration without a callback and exits non-zero", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'commands.register({',
          '  id: "fixture:no-callback",',
          '  name: () => t("cmd.open"),',
          '});',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain("no callback for fixture:no-callback");
  });

  it("expands a loop-bound template id and records prefix factories as families", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'const disposers = [',
          '  ...Array.from({ length: 8 }, (_, i) => {',
          '    const n = i + 1;',
          '    return commands.register({',
          '      id: `app:go-to-tab-${n}`,',
          '      name: () => t("cmd.goToTab", { n }),',
          '      callback: () => {},',
          '    });',
          '  }),',
          '  commands.register({',
          '    id: `${this.manifest.id}:${command.id}`,',
          '    name: `${this.manifest.name}: ${command.name}`,',
          '    callback,',
          '  }),',
          '];',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dynamic ids: 8 resolved from expressions");
    expect(result.stdout).toContain("declared families: 1");
    expect(result.stdout).toContain("family: <manifest-id>:<command-id> (external-plugin-command)");
  });

  it("reports a factory family missing its callback and exits non-zero", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'commands.register({',
          '  id: `${this.manifest.id}:${command.id}`,',
          '  name: `${this.manifest.name}: ${command.name}`,',
          '});',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain("factory command without callback");
  });

  it("accepts a trailing shorthand callback without a comma on literal registrations", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'function register(callback: () => void) {',
          '  commands.register({',
          '    id: "app:foo",',
          '    name: () => t("cmd.open"),',
          '    callback',
          '  })',
          '}',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("command ids: 1 unique / 1 literals | i18n keys used: 1");
  });

  it("accepts a trailing shorthand callback without a comma on factory families", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'function register(callback: () => void) {',
          '  commands.register({',
          '    id: `${this.manifest.id}:${command.id}`,',
          '    name: `${this.manifest.name}: ${command.name}`,',
          '    callback',
          '  })',
          '}',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("declared families: 1");
  });

  it("does not count a callback mentioned only in a comment or string", () => {
    const result = runRegistryCheck([
      {
        path: join("src", "command.ts"),
        content: [
          'commands.register({',
          '  id: "fixture:commented-callback",',
          '  name: () => t("cmd.open"),',
          '  // callback',
          '  note: "callback"',
          '});',
        ].join("\n"),
      },
      { path: join("src", "core", "i18n", "en.ts"), content: I18N },
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain("no callback for fixture:commented-callback");
  });
});
