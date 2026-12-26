# ADR 0010 · 桌面 IPC 单源契约、统一命令入口与宿主栈

- **Status**: Revised
- **Scope**: `packages/contracts/`、`apps/desktop/src-tauri/`、`apps/desktop/ui/`
- **Context**: 手工复制跨层契约、分散窗口守卫、字符串报错与外围自研轮子叠加会放大漂移与维护成本。

## Decision & Invariants

### 契约、命令与适配器边界

- **Rust SSOT（`@pamu/contracts`）**：DTO、常量、IPC 命令包装与事件名经 `tauri-specta` v2 + `specta` 生成至 `@pamu/contracts`，由 CI 比对与 `bun test` 运行时覆盖断言守护；前端禁手写 DTO 或镜像常量。
- **双前缀命令与失败信封**：全部 `#[tauri::command]` 归 `apps/desktop/src-tauri/src/commands/`，仅用 `shell_*`（宿主壳层，含右侧非特权子 WebView 与按需本机 `127.0.0.1` 只读 `.html` 预览）与 `agent_*`（Runtime/执行根目录）双前缀，默认强制 `MainWindow` 提取器守卫并于 `lib.rs` 注册。IPC 拒绝返回 `CommandFailureEnvelope`（`命令失败码` + `Pamu 错误编号` + 脱敏兜底 message）；前端按 `code` 经 i18n 本地化，禁字符串子串匹配。
- **单一 IPC 入口**：`apps/desktop/ui/agent/bridge.ts` 为 `@tauri-apps/api` 唯一入口；禁业务 Store 叠加 `*Transport`/`*Deps` 透传层，禁生产代码保留测试钩子（`resetForTests`、`getToastSnapshot` 等）。

### 打包、驻留、进程树与退出

- **打包基线**：官方 NSIS 模板 + `bundle.windows.nsis.installerHooks`；纯桌面 `crate-type = ["rlib"]`；根 `Cargo.toml` 统一 `[profile.dev]`（`debug = "line-tables-only"`）、`[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`strip = "symbols"`、`panic = "unwind"`）与 `[workspace.dependencies]`；macOS `minimumSystemVersion: "12.0"`；Linux `.deb` 声明 `libayatana-appindicator3-1 | libappindicator3-1`；严格 CSP（`object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`）+ `build.removeUnusedCommands`。
- **日志、几何与驻留**：`tauri-plugin-log` 轮转（1 活跃 + 9 归档，单文件 `5 MiB`、总量 `50 MiB`，保留结构化 `kv`）+ 启动清 `> 7 d`；`single-instance` + 单一 `running` 标记；`panic_hook` 写独立 `crash.log`（`5 MiB × 2`）；Unix `RLIMIT_NOFILE <= 10,240`。轻量几何持久化补显示器 `work_area` 夹紧。原生系统托盘（Win/Linux 受 `closeToTray` 控制且无托盘平滑降级；macOS 先退全屏再隐藏；退出与更新安装前显式 `remove_tray_by_id`）。Rust 包装 `tauri-plugin-notification`（1.0 点击激活主窗）；活跃轮次启用 `keepawake`（归零后 `60 s` 宽限）。独立 `uiFontSize`/`codeFontSize`（`12–20px`）、整页原生缩放 `uiZoomPercent`（`Webview::set_zoom`）、全局 `outboundProxy`（`system|direct|custom` + `NO_PROXY` 注入唯一共享 `reqwest::Client` 与子进程）及侧边栏实时状态圆点。
- **进程树与异步退出**：常规子进程统一经 `process-wrap`（Win `CREATE_SUSPENDED` + JobObject；Unix `KillOnDrop` + PGID）；CI 启用 `clippy::disallowed_methods` 禁裸 `Command::new`。后台任务与 `15 s` 退出屏障统一用 `tokio-util`（`CancellationToken` + `TaskTracker`），并辅以独立 OS 线程 `pamu-exit-watchdog` 超时兜底（防 Tokio worker 饥饿/死锁）；禁静默吞锁中毒；单一摘要退出确认弹窗 + Win `WM_QUERYENDSESSION` 快速结算。

### 标准件与前端收敛

- **Rust 标准件**：`tauri-plugin-dialog`、`tauri-plugin-opener`、`rusqlite`、`semver`、`tempfile`、`jiff`、`vte`、`which`、`lru`、`ignore`、`grep-searcher`、`notify-debouncer-full`、`tokio-util`（含 `codec`）、`tokio-stream`、`r2d2_sqlite`、`chacha20poly1305`、`shlex`、`dunce`、`aho-corasick`、`regex`、`dirs`、`nucleo-matcher`。
- **前端栈收敛**：保留 `motion`、`es-toolkit`（`Mutex`/`Semaphore`/`Queue`/`isEqual`/`clamp`）、`cn`、`lru-cache`（Zustand 用 `upsertLruRecord`）、懒加载 `recharts`、`@tanstack/react-virtual`（整轮虚拟行与文件树）、`@base-ui/react`（含 Toast 与 `Mod+K` 命令面板）、`react-error-boundary`、`@leeoniya/ufuzzy`。`ui/features/` 收敛为 9 业务域 + `shell/` 唯一装配根，`biome.json` 与 `scripts/check-repo-invariants.ts` 守分层、零循环与禁兄弟域互引，零模块导入期 `.subscribe()` 与全局可变回调表。

## Rejected & Trade-offs

- **Rejected**: 分叉 `tauri.nsi`；第二 WebView 托盘面板；`rfd`、`open`、`tauri-plugin-window-state`、`sonner`、`cmdk`、`p-queue`、`@legendapp/list/react`、`react-aria-components`、`ansi-to-react`、`@internationalized/date`、闲置 `@xyflow/react`（P2 再引）、手工复制 DTO / 独立模拟后端（`apps/desktop/ui/agent/transport.ts` 仅保留作窄类型化 `bindCommand` 测试覆写接缝）。
- **Trade-off**: 无前端第二套模拟后端，开发验收走 `bun run tauri dev`，单测于唯一窄接缝注入响应。
