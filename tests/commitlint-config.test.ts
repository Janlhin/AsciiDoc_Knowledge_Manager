/**
 * Issue #665 — commit-msg 门禁回归：
 * commitlint 的 type-enum 白名单必须对未知类型（如历史里的 `integrate:` /
 * `merge PR #xxx:` 前缀）直接失败，而标准 Conventional Commits 消息应通过。
 *
 * 直接调真实 CLI（与 .husky/commit-msg 同一条 `commitlint`），避免只测配置对象。
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("../node_modules/@commitlint/cli/lib/cli.js", import.meta.url));

function lintMessage(message: string): { status: number | null; output: string } {
  const res = spawnSync(process.execPath, [CLI], {
    cwd: REPO_ROOT,
    input: message,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

describe("commitlint commit-msg gate (#665)", () => {
  it("rejects the non-standard `integrate:` type", () => {
    const { status, output } = lintMessage("integrate: merge 40 PRs batch 2026-12-31");
    expect(status).not.toBe(0);
    expect(output).toContain("type-enum");
  });

  it("rejects the non-standard `merge PR #xxx:` prefix", () => {
    const { status, output } = lintMessage("merge PR #602: feat(settings): 快照导出/导入");
    expect(status).not.toBe(0);
    // "merge PR #602: ..." 解析不出合法 type，被 type-empty 拦下（而非放行）
    expect(output).toMatch(/type-enum|type-empty/);
  });

  it("rejects an over-long header (>100 chars)", () => {
    const { status, output } = lintMessage(`fix(editor): ${"x".repeat(120)}`);
    expect(status).not.toBe(0);
    expect(output).toContain("header-max-length");
  });

  it("accepts a conventional feat/fix message with a Chinese subject and issue ref", () => {
    expect(lintMessage("fix(editor): 修复光标位置 (#683)").status).toBe(0);
    expect(lintMessage("feat(settings): 设置与工作区快照导出/导入").status).toBe(0);
  });
});
