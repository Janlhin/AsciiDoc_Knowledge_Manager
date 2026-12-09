// @vitest-environment jsdom
/**
 * A13: anti-pattern regression guards.
 *
 * These tests pin the existing security boundaries so a future change cannot
 * quietly reopen them. They add NO runtime feature — pure functions, existing
 * exported interfaces and source scans only, no Tauri, no network.
 *
 * Covered:
 *  - include expansion rejects jail escapes, absolute paths, remote URLs,
 *    cycles and depth/byte ceilings (reuses `expandIncludes`);
 *  - restricted-mode passthrough neutralization escapes `++++` / `pass:[]` /
 *    inline `+++`, while `----` code blocks and `[stem]` blocks are preserved;
 *  - plugin / vault paths reject traversal and absolute targets;
 *  - static scans: production code never opens an unsafe AsciiDoc mode, and the
 *    AI proofread module never reaches for a vault write API.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandIncludes } from "@core/includeExpand";
import { restrictAdocPassthrough } from "@core/adocPassthrough";
import { joinVaultPath } from "@core/docsAsCode";
import { parsePluginPermissions } from "@core/pluginPermissions";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { EventBus } from "@core/events";

const SRC_DIR = join(process.cwd(), "src");

function readFrom(files: Record<string, string>): (p: string) => Promise<string> {
  return async (p) => files[p] ?? "";
}

/* ---------------- include expansion guards ---------------- */

describe("include expansion — jail / remote / cycle / ceilings", () => {
  it("rejects a `../` escape that resolves to a vault file", async () => {
    const files = {
      "root.adoc": "include::../secret.adoc[]\n",
      "secret.adoc": "secret body\n",
    };
    const readPaths: string[] = [];
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: async (p) => {
        readPaths.push(p);
        return files[p] ?? "";
      },
    });
    expect(readPaths).toEqual(["root.adoc"]);
    expect(res.warnings.some((w) => w.message.includes("越出仓库根"))).toBe(true);
    expect(res.text).toContain("include::../secret.adoc[]");
    expect(res.text).not.toContain("secret body");
  });

  it("does not read an absolute host path", async () => {
    const files = { "root.adoc": "include::/etc/passwd.adoc[]\n" };
    const readPaths: string[] = [];
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: async (p) => {
        readPaths.push(p);
        return files[p] ?? "";
      },
    });
    expect(readPaths).toEqual(["root.adoc"]);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.text).toContain("/etc/passwd.adoc");
  });

  it("rejects remote URLs outright", async () => {
    const files = { "root.adoc": "include::https://example.com/x.adoc[]\n" };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.warnings.some((w) => w.message.includes("远程"))).toBe(true);
    expect(res.text).toContain("https://example.com/x.adoc");
  });

  it("stops a two-node cycle without hanging", async () => {
    const files = {
      "a.adoc": "include::b.adoc[]\n",
      "b.adoc": "include::a.adoc[]\n",
    };
    const res = await expandIncludes({
      fromPath: "a.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.warnings.some((w) => w.message.includes("环"))).toBe(true);
    expect(res.text).toContain("include::b.adoc[]");
  });

  it("stops at the depth ceiling", async () => {
    const files = {
      "root.adoc": "include::a.adoc[]\n",
      "a.adoc": "include::nested.adoc[]\n",
      "nested.adoc": "nested body\n",
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
      maxDepth: 1,
    });
    expect(res.warnings.some((w) => w.message.includes("深度"))).toBe(true);
    expect(res.text).not.toContain("nested body");
  });

  it("stops at the byte ceiling and keeps the include line", async () => {
    const files = { "root.adoc": "include::big.adoc[]\n", "big.adoc": "x".repeat(500) };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
      maxBytes: 10,
    });
    expect(res.warnings.some((w) => w.message.includes("字节"))).toBe(true);
    expect(res.text).toContain("include::big.adoc[]");
  });
});

/* ---------------- passthrough neutralization guards ---------------- */

describe("restricted passthrough neutralization", () => {
  it("escapes ++++ blocks, pass:[] and inline +++", () => {
    const out = restrictAdocPassthrough(
      ["++++", "<style>body{}</style>", "++++", "", "pass:[<b>x</b>]", "see +++<i>y</i>+++"].join("\n"),
    );
    expect(out).toContain("....\n<style>body{}</style>\n....");
    expect(out).toContain("pass\\:[<b>x</b>]");
    expect(out).toContain("\\+\\+\\+<i>y</i>\\+\\+\\+");
  });

  it("preserves ---- code blocks and [stem] blocks untouched", () => {
    const source = [
      "----",
      "* [ ] list stays code",
      "----",
      "[stem]",
      "++++",
      "sqrt(4) = 2",
      "++++",
    ].join("\n");
    expect(restrictAdocPassthrough(source)).toBe(source);
  });
});

/* ---------------- plugin / vault path guards ---------------- */

describe("path containment", () => {
  it("clamps `..` segments that escape the root", () => {
    expect(joinVaultPath("a/b", "../../x")).toBe("x");
    expect(joinVaultPath("", "../../etc/passwd")).not.toContain("..");
  });

  it("rejects traversal and absolute targets at the vault write API", async () => {
    const vault = new Vault(new MemoryVaultAdapter({ "ok.md": "hi" }), new EventBus());
    for (const hostile of ["../outside.md", "..\\outside.md", "/etc/passwd", "C:/Windows/x.ini"]) {
      await expect(vault.modify(hostile, "x"), hostile).rejects.toThrow(/unsafe vault path/);
    }
  });

  it("rejects malformed permission declarations instead of trusting them", () => {
    const bad = parsePluginPermissions({ permissions: ["vault.read", "nope", 7] });
    expect(bad.permissions).toEqual(["vault.read"]);
    expect(bad.issues).toHaveLength(2);
    expect(parsePluginPermissions({ permissions: "vault.read" }).issues).toHaveLength(1);
  });
});

/* ---------------- static source scans ---------------- */

function walkTs(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkTs(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Strip // line and /* block comments so doc mentions cannot trip the guard. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

describe("static production-code guards", () => {
  const tsFiles = walkTs(SRC_DIR);

  it("never opens an unsafe AsciiDoc safe mode", () => {
    for (const file of tsFiles) {
      const code = stripComments(readFileSync(file, "utf8"));
      expect(code, file).not.toMatch(/SafeMode\.UNSAFE/);
      expect(code, file).not.toMatch(/safe:\s*["']unsafe["']/);
    }
  });

  it("keeps the AI module off the vault write API", () => {
    const aiDirs = ["features/ai", "core/llm"].map((d) => join(SRC_DIR, d));
    const aiFiles = tsFiles.filter((f) => aiDirs.some((d) => f.startsWith(d)));
    expect(aiFiles.length).toBeGreaterThan(0);
    for (const file of aiFiles) {
      const code = stripComments(readFileSync(file, "utf8"));
      expect(code, file).not.toMatch(/vault\.modify|vault\.write|writeFile|modifyBinary/);
    }
  });

  it("proofread findings carry no write-action field (no range/replacement proposal)", () => {
    const source = readFileSync(join(SRC_DIR, "core/llm/proofread.ts"), "utf8");
    const start = source.indexOf("export interface ProofreadIssue");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("}", start);
    const block = source.slice(start, end);
    expect(block).not.toMatch(/\breplacement\b/);
    expect(block).not.toMatch(/\brange\b/);
  });
});
