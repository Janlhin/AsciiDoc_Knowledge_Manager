## 变更摘要

<!-- 一句话说清本 PR 改了什么、为什么改；关联的 issue / 任务编号写在这里。 -->

## 验证命令与证据

<!-- 本地实际跑过的命令与结果，逐条列出；没跑的检查不要写“已通过”。 -->

- 命令：
- 结果：

### E2E 脚本与结果（改动涉及 `tests/e2e/` 或 `.calibration/` 时必填）

<!-- 逐条列出本次实际跑过的脚本名与 PASS/FAIL/SKIP；没跑的不要写“已通过”。
     新增 E2E 用例必须同步登记到 tests/e2e/smoke-suite.json，否则不会被任何 runner 执行。 -->

- 清单 suite：
- 跑过的脚本与结果：
- 证据文件（`tests/e2e/evidence/last-run.json` 或 CI artifact）：

## CI 结果

<!-- 提交后在本 PR 页面查看 CI 结论；逐条写明工作流名称与结论（success / failure / skipped）及运行链接。 -->

## 风险与回滚

<!-- 影响面与可能受影响的行为；回滚方式：未合并时删除本分支即可，影响面为 0；合并后用 git revert <commit>。 -->
