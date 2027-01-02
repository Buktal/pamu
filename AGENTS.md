# Pamu 工程规范

## 按触发条件先读

| 触发条件                                                                  | 必读文档                                                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 会话开工（文件存在时必先读）                                              | `AGENTS.local.md`（对外隔离、Git 授权、本地工作流、参考基准）          |
| 改动 `apps/desktop/ui/`                                                   | `DESIGN.md`（视觉令牌、组件规范、静态设计门禁）                        |
| 增改包、目录、模块门面、状态归属或跨层契约                                | `docs/architecture/overview.md`（进程拓扑、目录边界、Runtime/UI 分层） |
| 命名领域概念、查术语或触及 ADR 决策域                                     | `docs/agents/domain.md`（`GLOSSARY.md`、`docs/adr/README.md`）         |
| 增改配置、环境变量、上界/超时、Provider 能力、快捷键、数据路径或 IPC 契约 | `docs/reference/README.md`（须同步维护对应查表）                       |
| 读写 GitHub Issue/Spec 或分诊标签                                         | `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`         |
| 发布、签名、三平台回归、改文档结构或查路线图                              | `docs/README.md`                                                       |

## 决策与硬边界

- **规范先于代码**：用户当轮决定与既有规范/ADR 冲突时，先更新权威文档，再改代码。
- **长期定界**：工程与架构按长期演进最优定界（迁移成本仅排优先级，不因当前规模小降级方案）；仅对未立项业务功能克制范围。
- **彻底根治**：系统性或架构缺陷直接重构至唯一原语或主流标准件，同步迁完全部调用方；完整履约路线图范围，交付态零补丁、零过渡适配层。
- **零向后兼容**：数据库、配置、契约、IPC 与本地状态直接演进至当前基线，不做旧版本迁移或兼容层（除非用户明确同意）；高版本数据只拒开不覆写（见 ADR 0003）。
- **显式上界与延期触发**：随使用时长增长的资源（缓存、队列、日志、表行数等）须声明常量上界与超限策略，并以达界及超限测试验收；延期优化在 ADR/文档中记录可测触发阈值，不在当前引入冗余复杂度。
- **动态上游数据**：高频变动上游数据支持免发版拉取、本地缓存与按需用户覆盖；仅高频关键路径设兜底，低频故障直接暴露错误。

## 依赖与复用

- **通用能力选型顺序**：实现非 Pamu 私有业务的通用能力（工具/并发、UI 原语、解析、缓存、加解密/压缩、图表、时间、系统调用等）前，按序核查：① 复用 `Cargo.toml`/`package.json`/锁文件已有依赖 → ② 引入生态高星主流大库（`crates.io`/`npm`/`shadcn`）；同一能力域全仓收敛至单一覆盖面广的主流库（不并存竞品或零散微包），改动后清除零引用闲置依赖。
- **成熟库硬边界**：仅在生态无成熟标准件或属 Pamu 私有业务逻辑时手写；生产代码不因少装包、减体积、仅用少数函数或代码更短而移除成熟库或手写替代轮子。
- **业务单源复用**：业务通用逻辑单源维护（同语言归入既有共享模块，跨包抽 Workspace 共享包）。

## 代码规范

### 分层、寻址与布局

- **单向分层**：自上而下单向依赖、零循环。Rust 叶 crate（`core/platform/`、`core/provider-api/`）零内部工作区依赖，Runtime 与具体适配器解耦；前端 `ui/lib/`、`ui/state/` 零反向导入上层，`ui/components/`、`ui/agent/` 零导入 `features/`，`ui/features/*` 禁兄弟域互引并统一由 `features/shell/` 装配，`@tauri-apps/api/*` 仅限 `ui/agent/bridge.ts`（`biome.json`、`scripts/check-repo-invariants.ts` 强校验）。
- **单源路径寻址**：
  - TS/TSX：同目录用 `./`，跨目录用包级锚点（`@/*`、`#scripts/*`，测试专用 `#test/*`）或 `@pamu/*`，禁 `../`。
  - Rust：内部 crate 路径仅在根 `Cargo.toml` `[workspace.dependencies]` 声明一次，子 crate 用 `{ workspace = true }`；生产代码跨 ≥ 2 层模块用 `crate::`，禁 `super::super::`。
- **包布局与门面**：子包平级独立，包根不混放业务源码、临时脚本或嵌套子包；多文件子模块经窄门面收口，入口文件（`App.tsx`、`index.ts(x)`、`mod.rs`、`lib.rs`）仅装配与导出；目录与文件按长期领域语义命名，语义变更同步重命名并更新调用方。

### 规模上限

| 维度                                              | 常规目标   | 硬上限       | 拆分与例外规则                                                        |
| ------------------------------------------------- | ---------- | ------------ | --------------------------------------------------------------------- |
| 单目录平铺生产文件                                | ≤ 12       | 15           | 按独立子职责垂直拆分（≤ 2 层）；禁按 `types`/`hooks`/`utils` 水平切分 |
| 手写生产单文件（含 `impl`）                       | 300–500 行 | 800 行       | 生成目录（`packages/contracts/`）与 CLI 目录（`components/ui/`）除外  |
| 纯逻辑函数/方法（Rust 生产 / `.ts` `.js` `.mjs`） | ≤ 50 行    | 100 行       | Rust 由 Clippy 计有效代码行；TS/JS 由 Biome 跳空行计                  |
| React 视图组件（`*.tsx`）                         | —          | 200 行       | 禁在 `*.tsx` 声明顶层 `use*` Hook（迁至 `.ts` 受 100 行约束）         |
| UI 入口门面（`ui/**/index.ts(x)`）                | —          | 单函数 30 行 | 仅装配与导出（纯重导出文件总行受 800 行上限）                         |

测试目录与生成目录放行函数行数上限。

### 契约与校验

- **跨语言契约单源**：Rust 为唯一源头，改动后跑 `mise run contracts-build` 生成至 `@pamu/contracts`（禁手改生成产物）；无法自动生成的跨端规则镜像维护并在文件头注明来源路径。
- **标签与常量**：判别联合标签值内联；多处须一致且无类型约束的字面量抽为共用常量。
- **边界校验与 Fail-fast**：外部输入在边界单次集中校验（前端跨边界重复结构统一用 `zod`，禁 `as unknown as T`/`as any as T` 与未校验 `JSON.parse(...) as T`）；内部信任契约 Fail-fast，零防御性兜底代码。
- **单错误出口**：入口校验失败与主流程异常共用同一 `catch` 出口；与静态检查冲突时按提示修正或重构，保持单出口。

### 注释

- 正式英文并随行为同步：函数/方法单行注释，类与模块头多行职责注释，非显然机制行内注释。
- 仅写当前职责、契约与不变式；不写外部参考、Issue/Ticket 编号或一次性开发上下文。

### 测试

- **固定落点与物理隔离**：
  - TypeScript：测试与桩统一置于包根 `test/`；生产源码零测试文件与测试钩子（`__test*`、`*TestOnly*`、`*ForTesting*`）。
  - Rust：黑盒验收测试置于 crate 根 `tests/`（多文件套件收口为 `tests/integration/main.rs`）；模块单测集中置于同级 `tests.rs`，仅在 `mod.rs`/`lib.rs` 声明外置 `#[cfg(test)] mod tests;`；其余生产 `.rs` 零 `#[cfg(...test...)]`/`cfg!(test)` 块或辅助代码；含 `lib.rs` 的 crate 声明 `[lib] doctest = false`，文档注释不写代码围栏，可运行示例入 `tests/` 或 `tests.rs`。
- **测试接缝**：优先经公共门面与传输接缝测外部可观测行为，仅私有不变式写内部单测。

## 文档规范

- 按 `docs/README.md` 受众分层写作（技术与决策文档用正式精炼书面语并对齐 `GLOSSARY.md`，规范单源、代码与配置直接引用源文件；`docs/user/` 面向终端用户、零内部黑话）。
- `docs/` 维持从 `docs/README.md` 可达的唯一父树形索引：每篇文档仅被唯一父索引链接，且仅链接直接子文档（零交叉引用）；变动 `docs/`、ADR 或参考项后同步索引、ADR 范围与 `docs/reference/` 查表，并跑 `mise run check:docs` 验收。

## 门禁与提交

- **验证命令**（`.config/mise.toml` 单源编排，`.config/lefthook.yml` 挂钩本地钩子并在 `pre-commit` 对暂存的 `.github/` 与 `scripts/**/*.sh` 同步运行 `actionlint`、离线 `zizmor`、`shellcheck`；`bun install` 通过 `trustedDependencies` 启用 `lefthook` 原生 `postinstall` 自动安装钩子，手动重装用 `bun run hooks:install`；部分任务在 `package.json` 提供 `bun run` 别名）：
  - 日常迭代：`mise run check:fast`（秒级静态门禁）；仅改文档：`mise run check:docs`；工作流与脚本：`mise run automation-lint`；分支增量：`mise run check:affected`；Rust 生产构建与 Lint 对齐：`mise run rust-check-prod`、`mise run rust-clippy`；跨平台 OS 边界 Rust 单测与集成测试：`mise run ci:rust-platform`（等价于 `cargo nextest run --locked --workspace -P ci-platform --no-fail-fast`）。
  - 推送或合入 `main` 前：必须通过 `mise run check:all`。
- **新增门禁原则**：可静态判定的约束优先固化到编译器（Rust/TS）或现有标准工具（Biome、`ast-grep`、`gitleaks`、`knip`、`cargo-deny`/`cargo-shear`）；仅确认生态无标准件的极简元约束才以 `scripts/check-repo-invariants.ts` 或 `xtask` 承载并接入 CI。
- **提交信息**：单行正式英文 Conventional Commits（`type: <summary>`，≤ 100 字符，零正文与页脚，由本地 `commit-msg` 钩子与 PR CI `commitlint` 强校验；本地手动校验可执行 `./node_modules/.bin/commitlint --from origin/main --to HEAD`）。
