# ADR 0018 · CI 流水线、静态门禁与多语言工具链标准化

- **Status**: Accepted
- **Scope**: `.config/`、`.github/workflows/`、`scripts/`、`xtask/`、`Cargo.toml`、`biome.json`、`sgconfig.yml`
- **Context**: 消除手写静态解析器、重复解析无缓存、CI 冗余编译与安全缺口，以主流标准件与编译器单源守护全仓不变式。

## Decision & Invariants

### Toolchain & Tasks

- **`mise` + `rust-toolchain.toml` SSOT**：`.config/mise.toml` 与 `.config/mise.lock` 锁定 `bun`/`node`/`ast-grep`/`cargo-nextest`/`cargo-deny`/`cargo-shear`/`git-cliff`/`tauri-cli`/`actionlint`/`gitleaks`/`shellcheck`/`zizmor`；Rust 工具链由 `rust-toolchain.toml` 独占。
- **任务编排**：全仓命令归 `mise` `[tasks.*]`（入口 `mise run check:all` / `check:fast` / `check:docs` / `check:affected` / `automation-lint`），Cargo 任务串行聚合避 `target/.cargo-lock` 争抢；`pre-push` 走轻量 `scripts/pre-push-check.ts`，CI 走 `dorny/paths-filter`。

### Compiler & Static Gates

- **Rust**：根 `Cargo.toml` 设 `[workspace.lints.rust] unsafe_code = "forbid"`（仅 `core/platform/Cargo.toml` 设 `"deny"`）、`[workspace.lints.clippy] too_many_lines = "deny"`（`100` 行）、`allow_attributes = "deny"`、`allow_attributes_without_reason = "deny"`（强制 `#[expect(..., reason = "...")]`）。全库 `doctest = false` 且禁文档代码围栏；`ProviderCapabilities` 加 `#[non_exhaustive]`；启用 `cargo-deny` 与 `cargo-shear`。`[profile.dev.package."*"] debug = false`、`build-override opt-level = 0`（仅热点包按需 `opt-level = 2`）。
- **TS / JS / CSS**：Biome 内置规则强校验 `noRestrictedElements`、`noExcessiveLinesPerFile`（`800`）与分级 `noExcessiveLinesPerFunction`（纯逻辑 `100` / `*.tsx` `200` / UI `index.ts(x)` `30`，测试 override 放行，生成目录排除）；接入 `bun audit --audit-level=high`。
- **`ast-grep` 与边界/密钥/死代码**：单规则单文件校验设计令牌、CSS Color 4/命名色、非 `App.css` `--*`、禁 `*.tsx` 顶层 `use*`、禁生产测试钩子、UI 门面禁 `class`/`enum`、禁 `as unknown as T`/`as any as T`/`JSON.parse(...) as T`、Rust `#[cfg(test)]` 隔离、`ProviderAccentColor::*` 与文档代码围栏。`.config/dependency-cruiser.cjs`（`--cache`）守 UI 分层与域隔离；`gitleaks`（`.gitleaks.toml`）拦密钥与私有路径；`knip --cache` 查死代码。
- **极薄不变式与脚本/文档**：`scripts/check-repo-invariants.ts` 守单文件 `<= 800`、单目录 `<= 15`、测试隔离、禁残留 `.d.ts`、`Bun.TOML.parse` 14-crate 传递依赖矩阵、`[lints] workspace = true` 与 `doctest = false`。`scripts/` 零 `.mjs`；`shellcheck` + PSScriptAnalyzer（`PSUseCompatibleSyntax` 5.1/7.0）。`remark`/`mdast` + `@pamu/contracts` 校验 `docs/` 单父树、ADR 范围与参考同步。

### Typecheck & IPC Contracts

- **单条 `tsc -b`**：项目引用隔离 Browser/Node/Bun/Contracts，`emitDeclarationOnly`，脱钩 JS Compiler API 并升级 TS 7.x。
- **IPC 契约与覆盖**：`tauri-specta` v2 默认只读校验零漂移（仅 `PAMU_UPDATE_CONTRACTS=1` 写盘）；事件映射编译期穷尽校验，命令与事件 100% 覆盖由 `apps/desktop/test/support/fakeTauriBridge.ts` + `verifyIpcCoverage.ts` 运行时断言。

### CI Governance & Release Pipeline

- **`ci.yml`**：聚合门禁 `re-actors/alls-green`，`CARGO_INCREMENTAL=0`，`fetch-depth: 1`，`changes` + 单机合并 `fast-checks`；`docker/ci.Dockerfile` 以 `@sha256:...` digest 固定（`container-images.yml` 重建 + Renovate 维护）；全部三端走 `.github/actions/setup-toolchain`。接入 `actionlint`、`zizmor --offline .github`、`commitlint`。`Swatinem/rust-cache` 设 `cache-bin: false`/`cache-on-failure: false`；`js-audit` 与 `cargo-deny` 禁缓存；`release.yml` 无缓存收窄投毒面。`rust-platform-checks` 单条 `nextest --workspace --lib` + `-E` filterset 防 feature 分裂重编。分支保护要求 `ci-gate` + up-to-date。
- **打包与发布**：`desktop-packages.yml` 经 `workflow_call` 串联在 `ci-gate` 后（防并发抢占稀缺 `macos-26` 配额）；macOS 单台 `macos-26` 串行产 `arm64` + `x64`。原子 `release.yml` 含 `preflight`（`CI Gate` 校验）→ `build-frontend-assets` → 三平台构建 → `publish`（`actions/attest-build-provenance`、`git-cliff`）。`xtask`（`--no-default-features` 可脱离 runtime 编译）统一承载 `verify-sig`（`minisign-verify` Ed25519 真验签）、`check-release-signing`、`collect-desktop-package`、`build-update-manifest`、`generate-release-notes`、`seed-smoke-db` 与 `verify-smoke-log`。

### Bounds & Deferred Triggers

- GHA 缓存按 key 版本管理受 10 GB LRU 淘汰（PR 不回写主缓存）；容器每周重建；打包上传分设 `timeout-minutes`。
- `sccache` 仅在 `rust-cache` 恢复 `> 30s` 或命中率 `< 60%` 时立项；`cargo-hakari` 仅在增量 `-p` 占总编译 `> 30%` 时立项。

## Rejected & Trade-offs

- **Rejected**: `moon` 与 `scripts/ci-plan.ts` 路由胶水；`ts.createSourceFile` 手写解析器；`tauri-action`（规避四端并发写 `latest.json` 竞态）；跨机 Remote Cache 编排器（15+ 独立子包后再评）。
- **Trade-off**: 依赖标准工具集合（`mise`、`ast-grep`、`depcruise`、`knip`、`cargo-deny`），换取零自研解析器负担与稳定增量反馈。
