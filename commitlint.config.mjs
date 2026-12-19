/**
 * Commit message lint（Conventional Commits）。
 *
 * - type 取本仓历史用过的集合：feat / fix / docs / chore / test / refactor /
 *   style / perf / ci / build / revert；scope 可选。
 * - header 放宽到 100 字符（历史提交常带 issue 号或较长描述）。
 * - subject 不强制大小写：汉字主题没有大小写之分，中英混排也不该被大小写
 *   规则误报，故关闭 subject-case；subject-full-stop 只认 ASCII 句点，
 *   中文句号“。”不受影响。
 */
export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "type-enum": [
      2,
      "always",
      ["feat", "fix", "docs", "chore", "test", "refactor", "style", "perf", "ci", "build", "revert"],
    ],
    "header-max-length": [2, "always", 100],
    "subject-case": [0, "always"],
  },
};
