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

- **工具链锁定与任务编排（`mise` + `moon`）**：
  - 使用 `mise`（`mise.toml` 与 `mise.lock`）作为跨语言运行时与门禁 CLI 版本的单一事实源（统一锁定 `bun`、`node`、`rust`、`moon`、`ast-grep`、`cargo-nextest`、`cargo-deny`、`cargo-shear`、`git-cliff`、`tauri-cli`、`actionlint`、`shellcheck`、`zizmor`）。
  - 使用 `moon` 统一本地与 CI 的 Bun + Cargo 项目图、受影响判定与内容哈希缓存（Cargo 任务聚合调用，避免多 Crate 并发争抢 `target/.cargo-lock`），彻底替换手写调度脚本与 `dorny/paths-filter`；全仓入口统一为 `workspace:check-all`（`bun run check:all`）与 `workspace:automation-lint`（`bun run check:automation`）。
- **编译器与标准静态门禁栈**：
  - **Rust**：根 `Cargo.toml` 声明 `[workspace.lints.clippy] too_many_lines = "deny"`（配 `clippy.toml` 100 行阈值）与 `[workspace.lints.rust] unsafe_code = "deny"`；10 个纯安全业务 crate 与 `xtask` 顶层声明 `#![forbid(unsafe_code)]`，仅平台 FFI 边界局部 `#[allow(unsafe_code)]`；非生产测试根文件顶部加 `#![allow(clippy::too_many_lines)]`，实现三平台单遍 Clippy；根 `[profile.dev.package."*"] debug = false` 与 `[profile.dev.build-override] opt-level = 0` 加速开发构建并缩减缓存体积；各 crate 禁用 `doctest`（`doctest = false`），文档注释禁止代码围栏；`ProviderCapabilities` 加 `#[non_exhaustive]` + 构造器由编译器防手写字面量；接入 `cargo-deny` 与 `cargo-shear`。
  - **TS / JS / CSS**：Biome 仅使用内置规则（含 `noRestrictedElements`、`noExcessiveLinesPerFile` 800 行、`noExcessiveLinesPerFunction`）；采用经验分级函数行数上限——纯逻辑 `.ts`/`.js`/`.mjs` ≤100 行、`*.tsx` 视图组件 ≤200 行、UI 入口门面 `index.ts(x)` 内单个函数 ≤30 行（不限制纯重导出文件总行），测试目录按路径 override 放行，生成目录全局排除；接入 `bun audit --audit-level=high`（`workspace:js-audit`）拦截高危 JS 供应链漏洞。
  - **跨语言自定义结构规则（`ast-grep`）**：统一按单规则单文件（`<rule-id>.yml` / `<rule-id>-test.yml`）承接 JSX `className`/`*ClassName`/`cn()`/`cva()` 设计令牌校验、CSS Color 4 字面量与命名色禁令、非 `App.css` 禁 CSS `--*` 令牌、禁止在 `*.tsx` 声明顶层 `use*` Hook、禁生产测试钩子、UI 门面禁 `class`/`enum`、Anti-Slop 类型安全规则（禁 `as unknown as T`/`as any as T` 与未校验 `JSON.parse(...) as T`）、Rust `#[cfg(test)]` 物理隔离、非白名单文件禁 `#[allow(unsafe_code)]` 与宽泛 `#[allow(warnings|clippy::all|clippy::too_many_lines)]`、`ProviderAccentColor::*` 硬编码禁令与文档代码围栏（含 `~~~` 与 `#[doc = ...]`）禁令。
  - **模块边界、死代码、仓级不变式与文档**：`dependency-cruiser`（`--cache`，仅在 `pre-push`/CI 执行）守住 UI 分层与兄弟 feature 域隔离；`knip --cache` 查全局未使用导出与依赖；极薄 `scripts/check-repo-invariants.ts` 统一守住单文件 ≤800 行、单目录 ≤15 文件、测试物理隔离、生产树禁残留 `.d.ts`、基于 `smol-toml` 直读全 14-crate `Cargo.toml` 的传递依赖矩阵（含 `pamu-platform`，免调用 `cargo`）、成员 `Cargo.toml` 的 `[lints] workspace = true` 与 `[lib] doctest = false`、`private-strings` 防外泄（并接入 `pre-commit` `--no-cargo --files` 拦截暂存文件）以及未跟踪非忽略文件扫描；`scripts/` 下零 `.mjs`（5 个仓级工具脚本全部转为严格 `.ts`，`scripts/ci-plan.ts` 采用 Node 24 原生可擦除语法），OS 脚本扁平归入 `scripts/packaging/` 与 `scripts/release/`（消除 `scripts/release/ci/`），PowerShell 门禁启用 `PSUseCompatibleSyntax`（`TargetVersions = @('5.1', '7.0')`）守住 PS5.1 兼容性；文档侧以 `remark` / `mdast`（含 GFM AST 与 `remark-validate-links`）替换手写 Markdown 正则并机械校验 `docs/` 单父树、ADR 范围索引、冒烟日志 `stage` 令牌与参考文档单源同步。
  - **类型检查与跨端 IPC**：全仓项目引用图统一为单条 `tsc -b`（被引用项目配 `emitDeclarationOnly` + 缓存 `declarationDir`），脱钩 `typescript` JS API 后升级 TypeScript 7.x；跨端 IPC 先以最难 10 命令（覆盖自定义 `MainWindow` 提取器、`Channel`、`u64/i64`、`CommandFailureEnvelope`、带数据 enum、自定义 serde、事件及最多参数命令）在保留 `generate_handler![]` 下跑通端到端试点，通过后单分支按模块全量切换 `tauri-specta` v2 + `specta` 替换 `ts-rs`，并以 `bun test --coverage` 校验真实调用覆盖。
- **CI 治理、打包与发布**：
  - `ci.yml` 聚合门禁改用 `re-actors/alls-green`，CI 设 `CARGO_INCREMENTAL=0` 避免增量产物膨胀；容器镜像由 `container-images.yml` 每周重建、按 `@sha256:...` digest 固定并由 Renovate 维护，接入 `actionlint`、`zizmor --offline .github`、`commitlint`（`commit-msg` 钩子）、关闭 `Swatinem/rust-cache` 的 `cache-on-failure` 并在 `ci.yml` / `desktop-packages.yml` 缓存 `~/.bun/install/cache`（`release.yml` 签名构建保持无 `rust-cache` 与无 JS 包缓存以收窄发布链路投毒面）；在 `rust-platform-checks` 复用已准备缓存直接补跑核心 crate（含 `pamu-platform`）的轻量 `--lib` 平台单测；个人仓库无法开启 Merge Queue 时，以分支保护 Required Status Checks（仅要求 `ci-gate`）+ `Require branches to be up to date before merging` + 管理员不可绕过 + AI 最小权限独立凭据保障 `main` 始终可构建。
  - 保留原子三段式 `release.yml`（不切换为 `tauri-action` 以规避四端矩阵并发写 `latest.json` 竞态并保留多通道签名与无签名 preview 能力），`publish` 接入 `actions/attest-build-provenance` 生成构建来源证明；`preflight` 补齐 `CI Gate` 前置校验，Windows 发布脚本改用 SHA-256 校验的 `artifact-signing-cli` 并补校 `TimeStamperCertificate` 与可选发布者主体；前置单次前端/桥构建，Ubuntu 复用 CI 镜像与预构建冒烟镜像，`macos-x64` 采用 Apple Silicon 交叉编译；变更日志改用 `git-cliff`，独立 `xtask`（`--no-default-features` 可脱离 `pamu-agent-runtime` 编译）统一承载 `verify-sig`（`minisign-verify` Ed25519 真密码学验签）、`check-release-signing`、`collect-desktop-package`、`build-update-manifest`（进程内验签）、`generate-release-notes` 与基于 runtime 真实初始化 API 的 `seed-smoke-db`，使 `ci.yml:frontend` 移除 Rust/`xtask`/`git-cliff` 安装且 `release.yml:{preflight,publish}` 移除 Bun/Node/`bun install`（商用代码签名启用后再增独立无密钥签后冒烟与 Build/Sign 隔离）。
- **显式上界与延期优化触发条件**：
  - `moon` 本地缓存定期 `moon clean --lifetime 7 days`；GHA 缓存按 key 版本号管理并受 10 GB LRU 淘汰（PR 不回写主缓存）；容器镜像每周重建并按 digest 引用；打包与上传步骤分设 `timeout-minutes`。
  - `sccache` 仅在 `Swatinem/rust-cache` 恢复耗时 >30s 或命中率 <60% 时立项；`cargo-hakari` 仅在增量 `-p` 子集编译占 CI 总编译时长 >30% 时立项；`src-tauri` 托管状态收敛为单一容器另立独立 ADR。

## 权衡

- **收益**：手写门禁与元测试代码量削减约 95%（≤350 行残留私有逻辑）；预提交与缓存命中复跑达到 50×–1000× 提速，类型检查提升 ~10×，消除 8 类静态盲区与假校验。
- **代价**：引入 `mise`、`moon`、`ast-grep`、`dependency-cruiser`、`knip`、`cargo-deny` 等行业标准工具的初始配置学习成本，以及一次性的存量超长 UI 函数拆解与 `tauri-specta` 迁移成本。
