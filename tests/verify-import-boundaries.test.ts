/**
 * Regression tests for the import-direction boundary guard (#210).
 * Pure-function checks only: no app boot, no DOM, no fixture files on disk.
 */
import { describe, expect, it } from "vitest";
import {
  checkEdge,
  checkSources,
  findSpecifiers,
} from "../scripts/verify-import-boundaries.ts";

describe("import boundary guard (#210)", () => {
  it("extracts static, type, re-export and dynamic specifiers but ignores comments/strings", () => {
    const text = [
      "// import { Bad } from '@features/editor/EditorPane';",
      "/* import '@compat/obsidian/loader'; */",
      "import type { Foo } from '@core/types';",
      "export { bar } from './bar';",
      "const mod = await import('@features/palette/CommandPalette');",
      "const msg = \"from '@app/AppContext'\";",
    ].join("\n");
    expect(findSpecifiers(text).map((s) => s.value)).toEqual([
      "@core/types",
      "./bar",
      "@features/palette/CommandPalette",
    ]);
  });

  it("blocks core -> features/app/compat via alias and relative paths", () => {
    expect(checkEdge("src/core/util.ts", "@features/editor/EditorPane", 1)).toHaveLength(1);
    expect(checkEdge("src/core/util.ts", "@app/AppContext", 1)).toHaveLength(1);
    expect(checkEdge("src/core/llm/client.ts", "../../app/App.tsx", 1)).toHaveLength(1);
    expect(checkEdge("src/core/util.ts", "@core/vault", 1)).toHaveLength(0);
  });

  it("blocks cross-feature imports except the explicit legacy allow-list", () => {
    expect(checkEdge("src/features/ai/AiPanel.tsx", "@features/editor/EditorPane", 1))
      .toHaveLength(1);
    expect(checkEdge("src/features/editor/EditorPane.tsx", "../tags/TagsPanel", 1))
      .toHaveLength(1);
    expect(checkEdge("src/features/editor/EditorPane.tsx", "@features/contextmenu/ContextMenu", 1))
      .toHaveLength(0);
    expect(checkEdge("src/features/editor/EditorPane.tsx", "./cmExtensions", 1))
      .toHaveLength(0);
  });

  it("blocks compat -> features/app and restricts compat/obsidian to allow-listed upper layers", () => {
    expect(checkEdge("src/compat/obsidian/loader.ts", "@features/editor/EditorPane", 1))
      .toHaveLength(1);
    expect(checkEdge("src/plugins/editor.ts", "@compat/obsidian/loader", 1)).toHaveLength(1);
    expect(checkEdge("src/app/App.tsx", "@compat/obsidian/loader", 1)).toHaveLength(0);
    expect(checkEdge("src/main.tsx", "@compat/obsidian/component", 1)).toHaveLength(0);
    expect(checkEdge("src/compat/obsidian/ui.ts", "./component", 1)).toHaveLength(0);
  });

  it("reports violations with file and line via checkSources", () => {
    const violations = checkSources([
      { path: "src/core/a.ts", text: "import { X } from '@features/tags';\n" },
    ]);
    expect(violations).toEqual([
      {
        file: "src/core/a.ts",
        line: 1,
        specifier: "@features/tags",
        rule: "core must not import features/app/compat",
      },
    ]);
  });
});

describe("template literal ${...} substitutions (#413)", () => {
  it("lexes imports inside a template substitution", () => {
    const text = 'const a = `x ${(await import("@features/foo/Bar"))}`;';
    expect(findSpecifiers(text)).toEqual([{ value: "@features/foo/Bar", line: 1 }]);
  });

  it("reports all three boundary violations hidden inside template substitutions", () => {
    const violations = checkSources([
      {
        path: "src/core/a.ts",
        text: 'const x = `pre ${await import("@features/tags/TagsPanel")} post`;',
      },
      {
        path: "src/features/ai/AiPanel.tsx",
        text: 'const x = `${await import("@features/editor/EditorPane")}`;',
      },
      {
        path: "src/compat/util.ts",
        text: 'const x = `${await import("@app/AppContext")}`;',
      },
    ]);
    expect(violations).toEqual([
      {
        file: "src/core/a.ts",
        line: 1,
        specifier: "@features/tags/TagsPanel",
        rule: "core must not import features/app/compat",
      },
      {
        file: "src/features/ai/AiPanel.tsx",
        line: 1,
        specifier: "@features/editor/EditorPane",
        rule: "features/ai must not import features/editor",
      },
      {
        file: "src/compat/util.ts",
        line: 1,
        specifier: "@app/AppContext",
        rule: "compat must not import features/app",
      },
    ]);
  });

  it("handles escaped ${, nested braces and nested template substitutions", () => {
    const text = [
      "const prose = `import '@features/editor/EditorPane'; \\${await import('@core/types')}`;",
      "const nested = `a ${ { value: await import(`b ${await import('@features/x/X')}`) } } ${await import('@app/AppContext')}`;",
    ].join("\n");
    expect(findSpecifiers(text).map((s) => s.value)).toEqual([
      "@features/x/X",
      "@app/AppContext",
    ]);
  });

  it("tracks line numbers across multiline template substitutions", () => {
    const text = [
      "const a = `line1",
      "line2 ${",
      "  await import('@features/foo/Bar')",
      "}`,",
      "`;",
    ].join("\n");
    expect(findSpecifiers(text)).toEqual([{ value: "@features/foo/Bar", line: 3 }]);
  });

  it("lexes consecutive substitutions and skips prose between them", () => {
    const text =
      "const a = `x ${await import('@features/foo/Bar')} mid {braces} ${await import('@core/types')} end`;";
    expect(findSpecifiers(text).map((s) => s.value)).toEqual([
      "@features/foo/Bar",
      "@core/types",
    ]);
  });

  it("does not treat import-looking prose in template body after a substitution as an import", () => {
    const text = "const note = `prose ${1} then import '@app/AppContext' here`;";
    expect(findSpecifiers(text)).toEqual([]);
  });

  it("keeps braces and escaped backticks in template body out of the token stream", () => {
    const text = "const t = `a {b} \\`c\\` ${1} tail`;";
    expect(findSpecifiers(text)).toEqual([]);
  });
});
