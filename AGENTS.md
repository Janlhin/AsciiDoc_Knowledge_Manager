# AGENTS.md

工程约束以 `README.adoc`、`docs/CONTRIBUTING.md` 与 `npm run verify` 为准；本文件只放 AI 协作相关约定。

**本文件是目录，不是手册。** 不放规范正文，只放命令入口、禁止清单、条款索引与项目特有约定。深层内容一律链接过去。

> 条款索引按**章节标题**检索而非 URL 锚点：GitHub 支持渲染 `.adoc`（见 [github/markup 的标记语言清单](https://github.com/github/markup#markups)），但渲染结果不受本仓控制、锚点也不保证稳定；标题文本可 `grep` 校验，且改标题时会在 diff 中暴露。根目录保留 `README.md` 作 Markdown 落地页是项目选择，不是平台限制。

## 强制命令入口

| 命令 | 作用 | 期望 |
| --- | --- | --- |
| `npm run verify` | 全量校验（lint + 样式 lint + 类型 + 脚本类型 + 命令注册 + 文档链接 + 格式库 + JSON Schema + 导入边界 + 覆盖率棘轮 + 单测 + 覆盖率 + 生产构建） | 退出码 0 |
| `npm run typecheck` | `tsc --noEmit` | 退出码 0，零错误 |
| `npm run build` | 前端产物构建 | 退出码 0 |
| `npm run tauri build --no-bundle` | 桌面可执行文件 | 产出 `src-tauri/target/release/adkm.exe` |
| `cargo build --release` | 仅 Rust 侧（在 `src-tauri/`） | 退出码 0 |

`verify` 当前含 lint（oxlint）、样式 lint（stylelint）、类型检查、脚本类型检查、命令注册校验、文档链接校验、格式库校验、JSON Schema 校验（`verify:json-schemas`）、导入方向边界校验（`verify:import-boundaries`，#210 / D-058）、孤立模块校验（`verify:orphan-modules`，#372 / D-064，`src/` 下每个模块须从生产入口可达或列入带理由的允许名单）、覆盖率阈值棘轮（`verify:coverage-ratchet`，#208 / D-057）、单测、覆盖率（v8，只升不降，当前阈值 lines 35 / statements 33 / functions 27 / branches 27）与生产构建。测试通道：`npm test` 已纳入 verify；覆盖率阈值已设（T-003 第 3 步）；Husky + lint-staged + commitlint 钩子已接入（T-005）；浏览器 E2E 走手动 workflow（T-004，见 `.github/workflows/e2e-manual.yml`）。

## 条款索引

| 主题 | 规范章节 |
| --- | --- |
| 五个必备文档与字段 | §文档先行：项目文档的建立、变更与校验 |
| 文档变更的三层校验 | §文档变更的三层校验 |
| 强制工具链基线 | §强制工具链基线 |
| 版本策略（不求最新） | §工具与运行时的版本策略：不求最新，求受支持且可复现 |
| 技术栈登记 | §技术栈登记与工具偏好 |
| 根目录白名单 | §目录结构与文件放置 |
| 脚本统一 Pwsh | §脚本执行基线：禁止 cmd / bat，统一 Pwsh |
| 四层防御与校验矩阵 | §四层防御模型 |
| 关键配置基线（TS / SCSS / 门禁） | §关键配置基线 |
| 对 AI 的硬性约束 | §对 AI 的硬性约束条款 |
| 歧义处理 | §歧义处理协议：不明白就问，并且做成选项 |
| 先搜寻后自研 | §先搜寻，后自研：代码与工具获取规范 |
| 原子化 | §原子化要求 |
| 提交与交付闭环 | §提交与交付闭环 |
| 版本号规则 | §版本号规则：SemVer 2.0.0 |
| 冗余清理 | §冗余清理与死代码治理 |
| 来源留痕 | §来源留痕（强制） |

## AI 协作协议（强制）

**歧义处理：不明白就问，并且做成选项**

- *必须询问*：需求存在多个合理解释；涉及删除、迁移、权限、对外发布或公开接口；会影响用户数据；两条规则相互冲突。
- *禁止询问*：可从仓库事实直接查证的（先 grep / 读文件）；本文件与项目文档已明确规定的；纯实现细节（命名、局部排布）。
- *提问格式*：给出 2–4 个选项，每项写清做法与代价，标注推荐项；一次不超过 4 问；用户回答前不动手。

**先搜寻，后自研：强制检索顺序与引入前评估**

- 检索顺序：① 本仓已有实现与导出（grep 符号名 / 包名）→ ② 标准库或已装依赖 → ③ 官方文档与规范 → ④ 才考虑新依赖或自写。
- 跳到第 ④ 步必须在 PR / 决策里写出「已检索但未找到」的证据（检索词与路径）；没有证据视为未检索。
- 引入新依赖前先评估：体积、许可、维护活跃度、是否已有等价能力；结果写进 `MANIFEST.adoc`，必要时 `DECISIONS.adoc` 留痕。

**三条参考路径与借鉴边界**

- *ref-study（只读研究）*：读源码理解做法，产出自己的实现与注释；记录研究来源，不复制代码。
- *adopt（采用）*：整段引入上游代码须许可兼容，保留原许可头，并在 `MANIFEST.adoc` 与 `docs/PROVENANCE.adoc` 登记。
- *reverse（复写）*：只依据可观察行为或公开 API 重写，不照抄源码。
- 未登记来源的复制一律禁止；三条路径都不允许把上游私有代码带进仓库。

**校验冗余 ≠ 代码冗余**

- *校验冗余*（保留）：对不可信输入的边界检查、类型收窄、门禁复跑、防御性断言——它们是安全层，不算重复代码。
- *代码冗余*（必须清）：同一逻辑存在两份可独立修改的实现、复制粘贴的工具函数。判据：一处改动是否必须同步改另一处。

**删除授权三名单**

- *白名单（可自行删除）*：构建产物与临时文件；有门禁证明（孤立模块检查 / knip 等）的零引用死代码。
- *灰名单（先提案再动手）*：跨模块重构、移动公共工具、修改公共约定——先在 PR / issue 说明范围与影响面。
- *黑名单（未经明确确认不得删除）*：测试与夹具、兼容层、`DECISIONS.adoc` / `TASKS.adoc` 等留痕记录、许可与版权头、用户数据。

## 项目文档

| 文件 | 职责 |
| --- | --- |
| [`README.adoc`](README.adoc) | 项目定位、技术栈、目录结构、运行与验收（根 `README.md` 是 GitHub 首页入口指针，正文在 `.adoc`） |
| [`DECISIONS.adoc`](DECISIONS.adoc) | 追加式决策日志 |
| [`TASKS.adoc`](TASKS.adoc) | 任务队列与待裁决台账 |
| [`MANIFEST.adoc`](MANIFEST.adoc) | 第三方来源登记 |
| [`docs/PROVENANCE.adoc`](docs/PROVENANCE.adoc) | 上游来源、改动清单、许可义务 |
| [`docs/plans/`](docs/plans/) | 各层实施计划（L2 起） |
| [`docs/product-placeholders.adoc`](docs/product-placeholders.adoc) | 产品身份占位符待填清单、系统默认值、未来 I18N 改造 |
| [`docs/README.adoc`](docs/README.adoc) | docs/ 目录文档索引：仓内文档与子目录入口（原 PR #5 的 `docs/README.md` 已转 AsciiDoc，见 `DECISIONS.adoc` D-048 补充） |
| [`docs/PLUGINS-MECHANISM-MAP.adoc`](docs/PLUGINS-MECHANISM-MAP.adoc) | issue #70：21 行核心功能 → 插件机制对照表（命令/事件/Store/视图/设置入口）与功能间依赖核查 |
| [`docs/perf-1000-adoc.adoc`](docs/perf-1000-adoc.adoc) | T-069 千篇 adoc 性能基准：脚本、实测数值、与章程 §9.1 目标对照 |
| [`docs/technical-decisions/ADR-0005-reference-status-boundary.adoc`](docs/technical-decisions/ADR-0005-reference-status-boundary.adoc) | T-070 三态引用判定边界、二值歧义根因与锚点不判的已知缺口 |
| [`docs/technical-decisions/ADR-0006-bundle-and-profile-layering.adoc`](docs/technical-decisions/ADR-0006-bundle-and-profile-layering.adoc) | issue #70：bundle / profile 三层分层、清单形状、profile 解析规则、迁移路径与待裁决项（提议稿） |
| [`docs/technical-decisions/ADR-0007-plugin-dependency-injection.adoc`](docs/technical-decisions/ADR-0007-plugin-dependency-injection.adoc) | ADR-0007：插件依赖注入（Cordis 式 `inject` 声明与类型化服务注册表）、兼容边界与后续演进 |
| [`docs/technical-decisions/ADR-0008-plugin-capability-seam.adoc`](docs/technical-decisions/ADR-0008-plugin-capability-seam.adoc) | ADR-0008：插件能力缝（permissions 分级强制：builtin/obsidian legacy 放行、external 按声明强制）、威胁模型与待拍板策略点 |
| [`docs/technical-decisions/ADR-0009-shell-layer-pluginification.adoc`](docs/technical-decisions/ADR-0009-shell-layer-pluginification.adoc) | ADR-0009：壳层功能插件化边界（search / attachment / editor 收编为真插件、settings 留核壳）、降级口径、落地顺序与堆叠冲突点 |
| [`docs/technical-decisions/ADR-0010-iframe-plugin-sandbox.adoc`](docs/technical-decisions/ADR-0010-iframe-plugin-sandbox.adoc) | ADR-0010：外部插件 iframe 真隔离与分阶段 API 桥接（issue #236 维护者裁决）、CSP/WebView 约束、阶段划分与迁移判定条件 |
| [`docs/release-checklist.adoc`](docs/release-checklist.adoc) | T-072 发版清单：前置检查、五处版本号同步、unsigned/signed 构建命令、产物校验、回滚与 blocked 项 |
| [`docs/gpu-graph-view.adoc`](docs/gpu-graph-view.adoc) | T-063 独立 GPU 图谱视图：模块边界、数据管线、降级矩阵、基准复跑命令、实测与已知缺口 |
| [`docs/t063-layout-pool.adoc`](docs/t063-layout-pool.adoc) | T-063 布局多核池：分片协议、SAB/transferable、CPU 四档、冻结/局部重排与实测曲线（#20 / D-050） |
| [`docs/t063-graph-motion.adoc`](docs/t063-graph-motion.adoc) | T-063 图谱动效：GPU 插值、显示位置拾取、分块剔除、reduced-motion、HUD 口径（#19 / D-051） |
| [`docs/t063-worker-pool.adoc`](docs/t063-worker-pool.adoc) | T-063 全应用线程池：优先级、四档、预览收编与重活例外台账（#21 / D-052） |
| [`docs/t063-bench.adoc`](docs/t063-bench.adoc) | T-063 性能基准体系：帧时间四件套、Worker×SAB 矩阵、soak、质量对比、CI 门禁（D-053） |
| [`docs/PROJECT-GOALS.adoc`](docs/PROJECT-GOALS.adoc) | 项目目标：三目标定位、实施顺序与明确不做的事（PR #75） |
| [`docs/format-contract.adoc`](docs/format-contract.adoc) | #73 格式契约：AsciiDoc-first 与 Obsidian 插件共处的格式边界、映射策略与验收标准（PR #78） |
| [`docs/IPC-ERROR-CONTRACT.adoc`](docs/IPC-ERROR-CONTRACT.adoc) | #118 IPC 错误契约：命令错误前缀/语义码字典、状态损坏显式报错规则与绝对路径禁令 |

文档格式：除本文件、`CLAUDE.md`、`.claude/` 约定、`demo-vault/` 与 `compat-fixtures/` 测试载荷、`docs/CONTRIBUTING.md`、`docs/SECURITY.md`、`.github/pull_request_template.md` 外，项目文档一律 AsciiDoc（`.adoc`）；根 `README.md` 只作 GitHub 首页入口指针，GitHub 支持渲染 `.adoc`，保留 `.md` 是首页入口策略，不是平台限制。迁移理由见 `DECISIONS.adoc` D-048。

## 禁止事项

- **禁止 `--no-verify`** 绕过 Husky 门禁。
- **禁止新增 `.cmd` / `.bat`**；脚本入口统一 PowerShell 7.4+。现有 `.mjs` 校准脚本为上游遗留，见 `TASKS.adoc` T-008。
- **禁止在功能提交中夹带主版本升级**；升级须独立 `chore(deps):` 提交，并在 `DECISIONS.adoc` 留痕。
- **禁止第二份规则副本**：`.cursorrules`、`CLAUDE.md`、`copilot-instructions.md` 只允许一行指向本文件。
- **禁止在根目录新增白名单外条目**，须先询问并获批准，批准后补 `README.adoc` 目录结构与 `DECISIONS.adoc`。
- **禁止用 `any` 关闭类型通道**；`strict` 全开，不使用 `@ts-ignore` 掩盖真实缺陷。
- **禁止删除测试或下调覆盖率阈值**来使门禁通过。

## 项目特有约定

- **两个文件永不转 SCSS**：`src/compat/obsidian/theme-bridge.scss`、`src/features/export/export.scss`（后缀已是 `.scss`，正文保持纯 CSS、不使用 Sass 语法）。二者经 Vite `?raw` 原文注入，转换后样式整体失效。
- **调色板保持 CSS 自定义属性**：`:root` 与 `html[data-theme]` 中的颜色字面量不得变量化为编译期常量，否则 Obsidian 主题的运行时覆盖链断裂。
- **样式改动须比对规则集合**：机械改动要求规则数不变、声明等价，仅在有意改变视觉时允许差异。
- **兼容层改动独立提交**：`src/compat/` 的任何改动单独成提交，用于度量其占用的开发时间比例（见 `DECISIONS.adoc` D-005）。
- **上游已冻结**：不 rebase、不合并上游分支。需要摘取上游某个提交时，按 `docs/PROVENANCE.adoc` 的临时远端步骤操作。
- **不要用 `asciidoctor -o /dev/null`**：在 Git Bash 下 `/dev/null` 会被解释为 Windows 设备名 `nul`，生成无法删除的文件。改用临时文件。

## 上下文可达性

本文件与五个文档中的所有相对链接必须可达，断链即失败。新增文档时，必须同时在上表增加一行指向它，否则该文档不构成约束。
