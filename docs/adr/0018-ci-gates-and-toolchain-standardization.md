# ADR 0018 · CI 流水线、静态门禁与多语言工具链标准化

- **Status**: Revised
- **Scope**: `.config/`、`.github/workflows/`、`scripts/`、`xtask/`、`Cargo.toml`、`biome.json`、`sgconfig.yml`
- **Context**: 消除多源路径过滤漂移、跨语言重复脚本、CI 缓存淘汰、托管 `macos-26` 长排队超时与主干并发锁饥饿，以单一标准件、编译器优先与 `mise` 原生增量路由守护全仓不变式。

## Decision & Invariants

### Toolchain & Tasks

- **`mise` + `rust-toolchain.toml` SSOT**：`.config/mise.toml` 与 `.config/mise.lock` 锁定 `bun`/`node`/`ast-grep`/`cargo-nextest`/`cargo-deny`/`cargo-shear`/`git-cliff`/`tauri-cli`/`actionlint`/`gitleaks`/`shellcheck`/`zizmor` 及 `artifact-signing-cli`（`github:Levminer/artifact-signing-cli`）；Rust 工具链由 `rust-toolchain.toml` 独占。
- **单源路径路由与任务编排**：全仓命令归 `mise` `[tasks.*]` 并声明显式 `sources`（有产出任务同时声明 `outputs`），移除改名重复的 `package.json` 薄包装（保持 `1:1` 同名入口）。本地日常校验走 `mise run --affected`（纳入未提交与未跟踪改动），`pre-push` 走 `mise run --affected --affected-committed`（`check:affected-committed`），CI `changes` 消费 `mise run --affected --affected-json`；容器镜像工作流使用声明式 `dorny/paths-filter`（移除手写 `git diff` 与 `fetch-depth: 0`）。收窄 `.config/` 触发范围使 `.config/deny.toml`/`.config/nextest.toml` 仅命中 Rust，`.config/cliff.toml` 命中 `rust-all` 与 `test:scripts`（不混入 `test:docs`）。Cargo 任务在 `rust-all` 内串行引用子任务避 `target/.cargo-lock` 争抢，并设 `wait_for = ["cargo-deny"]` 消除与在线 `cargo-deny` 的 `advisory-db` 竞态。

### Compiler & Static Gates

- **Rust**：根 `Cargo.toml` 设 `[workspace.lints.rust] unsafe_code = "forbid"`（仅 `core/platform/Cargo.toml` 设 `"deny"`）、`[workspace.lints.clippy] too_many_lines = "deny"`（`100` 行）、`allow_attributes = "deny"`、`allow_attributes_without_reason = "deny"`（强制 `#[expect(..., reason = "...")]`）。全库 `doctest = false` 且禁文档代码围栏；`ProviderCapabilities` 加 `#[non_exhaustive]`；启用 `cargo-deny`（本地 `rust-all` 默认 `--offline`，CI 与 `Cargo.lock`/`.config/deny.toml` 变动强制在线禁缓存）与 `cargo-shear`。`[profile.dev.package."*"] debug = false`、`build-override opt-level = 0`（仅热点包按需 `opt-level = 2`）；`apps/desktop/src-tauri/build.rs` 仅在 `debug` profile 缺失时创建空资源桩（移除 `tauri-resource-stubs` 与非测试 Rust 作业内的 Node 24）。`rust-check-prod` 精准聚焦存在 dev-dep 特性放大的生产目标并在三平台对称执行；`.config/nextest.toml` 拆分 `[profile.ci]`（`heavy-git-io-ci = 4`）与本地高吞吐 `[profile.default]`（`heavy-git-io-local = 8`）。
- **TS / JS / CSS**：Biome 2.6 内置规则强校验 `noRestrictedElements`、`noExcessiveLinesPerFile`（`800`）、分级 `noExcessiveLinesPerFunction`（纯逻辑 `100` / `*.tsx` `200` / UI `index.ts(x)` `30`，测试 override 放行，生成目录排除）、`style/noEnum`（UI `index.ts(x)`），以及经 `overrides` + `style/noRestrictedImports` 承接的静态 UI 分层与 `@tauri-apps/api/*` 仅限 `ui/agent/bridge.ts` 约束（每条 override 保留 `../` 与 `#test/*` 禁令）。循环依赖由独立 `mise run biome-cycles`（Biome `suspicious/noImportCycles`）在 `pre-push` 与 CI 守门；接入 `bun audit --audit-level=high`。
- **`ast-grep` 与边界/密钥/死代码**：启用 `sgconfig.yml` `utilDirs` 抽净同语言共享谓词（TSX `in-class-context`、Rust `rust-cfg-test-non-module`；因 `ast-grep` `utilDirs` 按 `language:` 强制绑定，跨 TSX/CSS 命名色正则保留各自单份）；合并 TS/JS 测试钩子规则并删除已被 Biome 覆盖的 `as any as` 与 `enum` 分支（规则同步重命名为 `ui-index-no-class`）；`ast-grep test` 按 `sources` 增量触发。`gitleaks`（`.gitleaks.toml`）拦密钥与私有路径（自定义规则测试独立成文件）；`knip --cache` 查死代码。
- **极薄不变式与脚本/文档**：`scripts/check-repo-invariants.ts` 守单文件 `<= 800`、单目录 `<= 15`、测试隔离、禁残留 `.d.ts`、动态兄弟 `ui/features/*` 互引禁令（排除 `features/shell/`）、`scripts/` 零 `.mjs`、始终执行的 `Bun.TOML.parse` 传递依赖矩阵（删除僵尸 `--no-cargo` 与 `repo-invariants-docs`，`pre-commit` 即拦截；删掉与 Cargo 原生重复的环检测）、`[lints] workspace = true` 与 `doctest = false`。`shellcheck` + PSScriptAnalyzer（`PSUseCompatibleSyntax` 5.1/7.0）。`remark`/`mdast` + `@pamu/contracts` 校验 `docs/` 单父树、HTML 链接、ADR 范围与参考同步（不重复 `remark-validate-links` 的相对 Markdown 链接存在性断言；`test:docs` 不混入发布/模板测试）。

### Typecheck & IPC Contracts

- **单条 `tsc -b`**：项目引用隔离 Browser/Node/Bun/Contracts，`emitDeclarationOnly`，脱钩 JS Compiler API 并升级 TS 7.x。
- **IPC 契约与覆盖**：`tauri-specta` v2 默认只读校验零漂移（仅 `PAMU_UPDATE_CONTRACTS=1` 写盘）；事件映射编译期穷尽校验，命令与事件 100% 覆盖由 `apps/desktop/test/support/fakeTauriBridge.ts` + `verifyIpcCoverage.ts` 运行时断言。

### CI Governance & Release Pipeline

- **`ci.yml`**：聚合门禁 `re-actors/alls-green`，`CARGO_INCREMENTAL=0`，`fetch-depth: 2`（供 `pull_request` / `push` 读取基线提交），`changes` 基于 `mise run --affected --affected-json`（`push: main` 同享路径过滤，纯文档合入免跑 Rust 与三平台，混合改动同步补跑 `docs-links` 与 `test:docs`）。合并 `fast-checks` 上传 `claude-bridge.mjs`；Ubuntu `rust-lint` 与 `rust-test` 合并为单一 `rust-ci` 作业（共享 `1` 次 `pamu-ci` 容器拉取与 `1` 份 Rust 缓存，消费桥接 artifact，Rust CI 零 Bun、非测试 Rust 作业零 Node 24）。`docker/ci.Dockerfile` 以 `@sha256:...` digest 固定并内联 Ubuntu 构建依赖（`container-images.yml` 以声明式 `dorny/paths-filter` 触发重建 + Renovate 维护，`push` 取 `fetch-depth: 2`，移除与 Dockerfile 重复的冒烟 `docker run`）；`package-*` 仅装单文件 `tauri-cli` 并设 `mise-cache: "false"`，使每 OS 环境收敛为 `1` 份 `mise` 缓存。普通 PR `CI Gate` 由 Ubuntu + Windows 守门，`macos-arm64`（`macos-15`）于 `push: main` 命中 OS 路径、PR 改动含 `target_os = "macos"` 的 Rust 文件或 diff、PR 打 `run-macos` 标签、每日定时打包与发版执行；`rust-platform-checks` 单条 `nextest --workspace --lib` + `-E` filterset 覆盖 `xtask` 并对称执行精准版 `rust-check-prod`。接入 `actionlint`、`zizmor --offline .github`（本地 `commit-msg` 挂钩 `commitlint`）。`Swatinem/rust-cache` 设 `cache-bin: false`/`cache-on-failure: false`；`js-audit` 与 CI `cargo-deny` 禁缓存；`release.yml` 零缓存、零 Bun。分支保护要求 `ci-gate` + up-to-date。
- **打包与发布**：`desktop-packages.yml` 经 `workflow_run`（监听 `main` 上已完成的 `CI` 推送运行且限定 `event == 'push'` 与 `conclusion == 'success'`）与 `ci.yml` 解耦，在独立的 `desktop-packages-${{ github.ref }}` 并发组内运行而不占用 `CI-refs/heads/main` 锁；`preflight` 统一承接 `schedule` 产物新鲜度检查与 `workflow_run` 提交对齐校验（检出 `workflow_run.head_sha` 并校验与默认分支 `HEAD` 一致）及 `mise run --affected`（`ci:packaging`）路径过滤，由 `build-frontend-assets` 自建前端与桥接共享产物（不依赖跨工作流 artifact 下载）；`Smoke Ubuntu (24.04 + 26.04)` 合并为单 Job 并内联容器启动脚本。`diagnostics::stage` 常量下沉至叶 crate `pamu-platform`（`core/runtime` 透明重导出），使 `xtask --no-default-features` 原生含 `verify-smoke-log` 并复用流式 `compute_file_sha256`；Linux 单次生成 SQLite 冒烟夹具（直接输出摘要）并分发给三端，Win/macOS 打包仅构建轻量 `xtask --no-default-features`。macOS 单台 `macos-15`（`MACOSX_DEPLOYMENT_TARGET=12.0`）串行产 `arm64` + `x64`。原子 `release.yml` 含 `preflight`（`xtask preflight-release` 做版本/签名/tag-vs-HEAD 校验与标准化输出，`release.yml` 前置 `gh release view` 秒级拦截重复 Tag 并经 `gh api` 校验 `CI Gate`，随后上传运行内 Linux `xtask` artifact）→ `build-frontend-assets` → 三平台构建（Ubuntu 复用 `xtask` artifact，不再保留重复的发布 Shell 胶水）→ `publish`（复用 `xtask` 执行单遍哈希 `prepare-release` 含 `git-cliff` 与进程内 Ed25519 验签、`actions/attest-build-provenance`、薄 `gh release create`）。`xtask` 统一 `tauri.conf.json` 解析，移除零调用方 `verify-sig`/`build-update-manifest`/`generate-release-notes` CLI 并脱钩 `regex` 依赖（改用 `jiff::Timestamp` 与极简字面量转义以精简 Win/macOS `--no-default-features` 打包编译，属 `AGENTS.md` 成熟库边界的显式 ADR 例外）；三端 OS 原生冒烟与 Win/macOS 原生签名适配保持薄接口。

### Bounds & Deferred Triggers

- GHA 缓存按 key 版本管理受 10 GB LRU 淘汰（PR 不回写主缓存，目标稳态 `< 7 GB`）；容器每周重建；打包上传分设 `timeout-minutes`。
- `sccache` 暂不引入（GitHub Actions Cache v2 易触发 `429` 限流退化）；仅当单仓 `Swatinem/rust-cache` 无法压回 `< 7 GB` 或迁移至自有 S3/GCS 后端时再评估。`cargo-hakari` 仅在增量 `-p` 占总编译 `> 30%` 时立项。

## Rejected & Trade-offs

- **Rejected**: `moon`、`scripts/ci-plan.ts` 与 `scripts/pre-push-check.ts` 路由胶水；`dependency-cruiser`（由 Biome 2.6 + `check-repo-invariants.ts` 取代）；`--no-cargo` 僵尸参数；`xtask verify-sig` 死 CLI 子命令；`sccache` GHA Cache v2 后端；`ts.createSourceFile` 手写解析器；`tauri-action`（规避四端并发写 `latest.json` 竞态）；跨机 Remote Cache 编排器（15+ 独立子包后再评）。
- **Trade-off**: 收敛至更小的标准工具集合（`mise`、Biome 2.6、`ast-grep`、`gitleaks`、`knip`、`cargo-deny`、`cargo-shear`），以单源规则与原生增量反馈替代多语言脚本与重叠门禁。
