/**
 * A6: include-expansion warning summary for the preview bar.
 *
 * Pins the pure render-ready shape:
 *  - an empty list summarizes to zero (bar renders nothing);
 *  - the full total count is kept, but only the first N entries are classified;
 *  - each existing expansion message maps to a stable reason bucket.
 */
import { describe, expect, it } from "vitest";
import {
  classifyIncludeWarning,
  summarizeIncludeWarnings,
  type IncludeWarningReason,
} from "@core/adocWarnings";
import type { IncludeWarning } from "@core/includeExpand";

function warn(line: number, message: string): IncludeWarning {
  return { line, message };
}

describe("A6 summarizeIncludeWarnings", () => {
  it("returns an empty summary for a clean expansion", () => {
    const summary = summarizeIncludeWarnings([]);
    expect(summary.total).toBe(0);
    expect(summary.entries).toEqual([]);
  });

  it("keeps the full total but only the first maxItems entries", () => {
    const warnings = [
      warn(1, "include 远程地址被拒绝: https://x/a.adoc"),
      warn(2, "include 无法解析: ghost.adoc"),
      warn(3, "include 越出仓库根: ../secret.adoc"),
      warn(4, "include 形成环: a -> b -> a"),
      warn(5, "include 超过深度上限，停止展开: deep.adoc"),
    ];
    const summary = summarizeIncludeWarnings(warnings, 3);
    expect(summary.total).toBe(5);
    expect(summary.entries).toHaveLength(3);
    expect(summary.entries.map((e) => e.line)).toEqual([1, 2, 3]);
  });

  it("classifies every existing expansion message into a stable bucket", () => {
    const cases: Array<[string, IncludeWarningReason]> = [
      ["include 远程地址被拒绝: https://x/a.adoc", "remote"],
      ["include 越出仓库根: ../secret.adoc", "escape"],
      ["include 形成环: a -> b -> a", "cycle"],
      ["include 超过深度上限，停止展开: deep.adoc", "limit"],
      ["include 超过文件数上限，停止展开: many.adoc", "limit"],
      ["include 超过字节上限，停止展开: big.adoc", "limit"],
      ["include 无法解析: ghost.adoc", "missing"],
      ["include 读取失败: broken.adoc", "readFailed"],
      ["include 别的问题: odd.adoc", "other"],
    ];
    for (const [message, reason] of cases) {
      expect(classifyIncludeWarning(message)).toBe(reason);
    }
  });
});
