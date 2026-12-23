# CI 流水线、静态门禁与多语言工具链标准化

状态：已采纳

## 背景

随仓库规模扩大（14 个 Rust Crate、桌面前端与测试逾 17 万行），仓内曾累积约 6,000 行手写静态解析脚本、任务编排脚本及对应元测试，带来四类系统性问题：

1. **重复解析与无缓存**：多个独立进程反复调用 `ts.createSourceFile` 解析同一批 UI 文件并手写 Rust 词法剥离器，本地预提交与增量验证缺乏内容哈希缓存；手抄 Crate 依赖表已导致本地 `pre-push` 修改适配器时漏检桌面宿主 `pamu`。
2. **工具链升级阻塞**：多个门禁脚本直接依赖 `typescript` 旧版 JS Compiler API，阻塞升级至 TypeScript 7 原生 Go 编译器。
3. **CI 冗余编译与安全缺口**：三平台重复运行两遍 Clippy、为 0 个文档测试重编宿主 Crate、`build:contracts` 串联前端桥构建并编译全 workspace、CI 容器引用可变 `:latest` 标签、发布更新签名仅校验字节头而未做 Ed25519 密码学验签、缺少 `commit-msg` 与 workflow 安全检查。
4. **规范与门禁口径不一致**：`AGENTS.md` 声明全局函数 ≤100 行，旧脚本却按函数名暗中豁免 165 个 UI 组件、Hook 与 Store 工厂。

## 决策

按「同类单库、编译器优先、主流标准件替代手写解析、零过渡补丁、显式资源上界」原则，确立全仓工程门禁与 CI 目标栈并按阶段落地：

- **工具链锁定与任务编排（`mise` 单源统一）**：
  - 使用 `mise`（`.config/mise.toml` 与 `.config/mise.lock`）作为跨语言运行时、门禁 CLI 版本与本地/CI 任务的单一事实源（统一锁定 `bun`、`node`、`ast-grep`、`gitleaks`、`cargo-nextest`、`cargo-deny`、`cargo-shear`、`git-cliff`、`tauri-cli`、`actionlint`、`shellcheck`、`zizmor`），Rust 编译器与组件由 `rust-toolchain.toml` 独占声明（零双写）。
  - 直接通过 `mise` 原生 `[tasks.*]` 承接全仓本地与 CI 命令（Cargo 任务聚合调用，避免多 Crate 并发争抢 `target/.cargo-lock`），依靠编译器原生增量（`tsc -b`、Cargo 指纹、`biome`/`ast-grep`/`gitleaks` 秒级扫描）、`pre-push` 轻量 `git diff` 路径路由（`scripts/pre-push-check.ts`）与 CI 侧 `dorny/paths-filter` 三路分流，彻底移除 `moon` 多层手工 glob 与 `scripts/ci-plan.ts` 路由胶水；全仓入口统一为 `mise run check:all`（`bun run check:all`）与 `mise run automation-lint`（`bun run check:automation`）。
- **编译器与标准静态门禁栈**：
  - **Rust**：根 `Cargo.toml` 声明 `[workspace.lints.clippy] too_many_lines = "deny"`（配 `clippy.toml` 100 行阈值）与 `[workspace.lints.rust] unsafe_code = "deny"`；10 个纯安全业务 crate 与 `xtask` 顶层声明 `#![forbid(unsafe_code)]`，仅平台 FFI 边界局部 `#[allow(unsafe_code)]`；非生产测试根文件顶部加 `#![allow(clippy::too_many_lines)]`，实现三平台单遍 Clippy；根 `[profile.dev.package."*"] debug = false` 与 `[profile.dev.build-override] opt-level = 0`（仅对 `libsqlite3-sys` 等少数单版本计算热点包保留 `opt-level = 2`，禁用全局第三方 `opt-level = 2`）加速开发构建并缩减缓存体积；各 crate 禁用 `doctest`（`doctest = false`），文档注释禁止代码围栏；`ProviderCapabilities` 加 `#[non_exhaustive]` + 构造器由编译器防手写字面量；接入 `cargo-deny` 与 `cargo-shear`。
  - **TS / JS / CSS**：Biome 仅使用内置规则（含 `noRestrictedElements`、`noExcessiveLinesPerFile` 800 行、`noExcessiveLinesPerFunction`）；采用经验分级函数行数上限——纯逻辑 `.ts`/`.js`/`.mjs` ≤100 行、`*.tsx` 视图组件 ≤200 行、UI 入口门面 `index.ts(x)` 内单个函数 ≤30 行（不限制纯重导出文件总行），测试目录按路径 override 放行，生成目录全局排除；接入 `bun audit --audit-level=high`（`workspace:js-audit`）拦截高危 JS 供应链漏洞。
  - **跨语言自定义结构规则（`ast-grep`）**：统一按单规则单文件（`<rule-id>.yml` / `<rule-id>-test.yml`）承接 JSX `className`/`*ClassName`/`cn()`/`cva()` 设计令牌校验、CSS Color 4 字面量与命名色禁令、非 `App.css` 禁 CSS `--*` 令牌、禁止在 `*.tsx` 声明顶层 `use*` Hook、禁生产测试钩子、UI 门面禁 `class`/`enum`、Anti-Slop 类型安全规则（禁 `as unknown as T`/`as any as T` 与未校验 `JSON.parse(...) as T`）、Rust `#[cfg(test)]` 物理隔离、非白名单文件禁 `#[allow(unsafe_code)]` 与宽泛 `#[allow(warnings|clippy::all|clippy::too_many_lines)]`、`ProviderAccentColor::*` 硬编码禁令与文档代码围栏（含 `~~~` 与 `#[doc = ...]`）禁令。
  - **模块边界、密钥扫描、死代码、仓级不变式与文档**：`dependency-cruiser`（`--cache`，在 `pre-push`/CI 执行）守住 UI 分层、兄弟 feature 域隔离与循环依赖；`gitleaks`（`.gitleaks.toml`，含内置密钥检测与私有路径/域名自定义规则，接入 `pre-commit` 与 `mise run secrets-scan`）拦截密钥与私有机密外泄；`knip --cache` 查全局未使用导出与依赖；极薄 `scripts/check-repo-invariants.ts` 统一守住单文件 ≤800 行、单目录 ≤15 文件（含 `--files` 增量模式）、测试物理隔离、生产树禁残留 `.d.ts`、基于 `smol-toml` 直读全 14-crate `Cargo.toml` 的传递依赖矩阵（含 `pamu-platform` 与适配器禁非测试依赖运行时，免调用 `cargo`）、成员 `Cargo.toml` 的 `[lints] workspace = true` 与 `[lib] doctest = false` 以及未跟踪非忽略文件扫描；`scripts/` 下零 `.mjs`，Shell 检查由 `shellcheck` 承接，PowerShell 门禁启用 `PSUseCompatibleSyntax`（`TargetVersions = @('5.1', '7.0')`）守住 Windows 打包/发布脚本的 PS5.1 兼容性；`remarkConfig` 与 `commitlint` 原生收拢进 `package.json`，文档侧以 `remark` / `mdast`（含 GFM AST 与 `remark-validate-links`）机械校验 `docs/` 单父树、ADR 范围索引、冒烟日志 `stage` 令牌与参考文档单源同步，移除测第三方工具与复抄配置的递归元测试。
  - **类型检查与跨端 IPC**：全仓项目引用图统一为单条 `tsc -b`（按 Browser / Node / Bun / Contracts 隔离 `lib` 与 `types`，被引用项目配 `emitDeclarationOnly` + 缓存 `declarationDir`），脱钩 `typescript` JS API 并升级 TypeScript 7.x；跨端 IPC 全量采用 `tauri-specta` v2 + `specta`（`export_contracts` 默认只读断言零漂移，仅 `PAMU_UPDATE_CONTRACTS=1` 写盘）；事件映射在 `apps/desktop/ui/agent/bridge.ts` 经 TypeScript 编译期穷尽校验，命令与事件运行时覆盖在 `apps/desktop/test/support/fakeTauriBridge.ts` 与 `verifyIpcCoverage.ts` preload 钩子中直接校验 100% 真实 `TAURI_INVOKE` / 事件监听覆盖（免 LCOV 与外部 AST 覆盖脚本）。
- **CI 治理、打包与发布**：
  - `ci.yml` 聚合门禁采用 `re-actors/alls-green`，CI 设 `CARGO_INCREMENTAL=0` 避免增量产物膨胀；全作业改用 `fetch-depth: 1`，前置轻量 `changes`（`dorny/paths-filter`）将自动化审计、文档、前端静态、类型检查与前端测试合并进单一 `fast-checks` job 以消灭多机排队与重复安装开销；`docker/ci.Dockerfile` 保持为稳定 OS 基础镜像（`ubuntu:24.04@sha256:...` + WebKit/GTK + `clang`/`mold` + `COPY --from=jdxcode/mise@sha256:...` + SHA-256 校验 `rustup-init`），由 `container-images.yml` 按触发源分离重建、按 `@sha256:...` digest 固定并由 Renovate 零冷却维护，全部三端作业统一经 `.github/actions/setup-toolchain` 按当次提交的 `.config/mise.lock` 与 `rust-toolchain.toml` 拉齐工具；接入 `actionlint`、`zizmor --offline .github`、`commitlint`（`commit-msg` 钩子）、全仓 `Swatinem/rust-cache` 统一设 `cache-bin: false` 与 `cache-on-failure: false`、`js-audit` 与 `cargo-deny` 禁缓存防漏洞陈旧假绿，并在 `ci.yml` / `desktop-packages.yml` 缓存 `~/.bun/install/cache`（`release.yml` 签名构建保持无 `rust-cache` 与无 JS 包缓存以收窄发布链路投毒面）；在 `rust-platform-checks` 经单条 `cargo nextest run --locked --workspace --lib` + `-E` filterset 复跑核心 crate、适配器与 runtime OS 边界单测，避免多命令 `-p` 子集触发 Cargo feature 分裂重编；`rust-test` 已包含 `pamu::ipc::tests::export_contracts`，仅独立改动 `packages/contracts/` 且未触发 `rust-test` 时单独跑 `contracts-check`；个人仓库无法开启 Merge Queue 时，以分支保护 Required Status Checks（仅要求 `ci-gate`）+ `Require branches to be up to date before merging` + 管理员不可绕过 + AI 最小权限独立凭据保障 `main` 始终可构建。
  - 保留原子三段式 `release.yml`（不切换为 `tauri-action` 以规避四端矩阵并发写 `latest.json` 竞态并保留多通道签名与无签名 preview 能力），`publish` 接入 `actions/attest-build-provenance` 生成构建来源证明；`preflight` 补齐 `CI Gate` 前置校验，Windows 发布脚本改用 SHA-256 校验的 `artifact-signing-cli` 并补校 `TimeStamperCertificate` 与可选发布者主体；前置单次前端/桥构建，Ubuntu 复用 CI 镜像与预构建冒烟镜像，macOS 在单台 `macos-15` runner 上串行构建并验收 `aarch64-apple-darwin` 与 `x86_64-apple-darwin`（`desktop-packages.yml:package-macos` 与 `release.yml:build-macos`），共享 host proc-macros/build-scripts 与单次 `dev` profile `xtask` 构建；`desktop-packages.yml` 仅在 `push main`、每日定时、手动触发或 PR 标记 `run-packaging` 时运行，避免与 PR `CI` 并发争抢稀缺 `macos-15` 配额导致 15 分钟排队取消；变更日志改用 `git-cliff`，独立 `xtask`（`--no-default-features` 可脱离 `pamu-agent-runtime` 编译）统一承载 `verify-sig`（`minisign-verify` Ed25519 真密码学验签）、`check-release-signing`、`collect-desktop-package`、`build-update-manifest`（进程内验签）、`generate-release-notes` 与基于 runtime 真实初始化 API 的 `seed-smoke-db`，使 `ci.yml:fast-checks` 无需安装 Rust/`xtask`/`git-cliff` 且 `release.yml:{preflight,publish}` 移除 Bun/Node/`bun install`（商用代码签名启用后再增独立无密钥签后冒烟与 Build/Sign 隔离）。
- **显式上界与延期优化触发条件**：
  - GHA 缓存按 key 版本号管理并受 10 GB LRU 淘汰（PR 不回写主缓存）；容器镜像每周重建并按 digest 引用；打包与上传步骤分设 `timeout-minutes`。
  - `sccache` 仅在 `Swatinem/rust-cache` 恢复耗时 >30s 或命中率 <60% 时立项；`cargo-hakari` 仅在增量 `-p` 子集编译占 CI 总编译时长 >30% 时立项；`src-tauri` 托管状态收敛为单一容器另立独立 ADR。

## 权衡

- **收益**：彻底消除手写静态解析器、多层任务路由胶水与测第三方工具的递归元测试；`fast-checks` 单机合并与 `fetch-depth: 1` 大幅缩短常规 CI 反馈，跨平台单命令 `nextest` 与精准 `dev` profile 将 Windows 冷编从 25m 压至 ~8m，消除 PR 并发抢占 `macos-15` 导致的排队失败。
- **代价**：保留 `mise`、`ast-grep`、`dependency-cruiser`、`knip`、`cargo-deny` 等核心行业标准工具；放弃跨机 Remote Cache 编排器（在当前单桌面壳 + 单 Rust workspace 体量下收益为负，未来扩展至 15+ 独立子包时可再评估）。
