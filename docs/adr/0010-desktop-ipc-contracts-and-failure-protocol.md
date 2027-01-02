# ADR 0010 · 桌面 IPC 单源契约、统一命令入口与宿主栈

- **Status**: Revised
- **Scope**: `packages/contracts/`、`apps/desktop/src-tauri/`、`apps/desktop/ui/`
- **Context**: 手工复制跨层契约、分散窗口守卫、字符串报错与外围自研轮子叠加会放大漂移与维护成本。

## Decision & Invariants

### 契约、命令与适配器边界

- **Rust SSOT（`@pamu/contracts`）**：DTO、常量、IPC 命令包装与事件名经 `tauri-specta` v2 + `specta` 生成至 `@pamu/contracts`，由 CI 比对与 `bun test` 运行时覆盖断言守护；前端禁手写 DTO 或镜像常量。
- **双前缀命令与失败信封**：全部 `#[tauri::command]` 归 `apps/desktop/src-tauri/src/commands/`，仅用 `shell_*`（宿主壳层，含右侧非特权子 WebView 与按需本机 `127.0.0.1` 只读 `.html` 预览）与 `agent_*`（Runtime/执行根目录）双前缀，默认强制 `MainWindow` 提取器守卫并于 `lib.rs` 注册。IPC 拒绝返回 `CommandFailureEnvelope { code, error_id, detail: Option<String> }`（`命令失败码` + `Pamu 错误编号` + 有界脱敏根因 `detail`，上限 `MAX_IPC_ERROR_DETAIL_BYTES = 1024`，家目录折叠 `~`，移除冗余 `message`）；前端按 `code` 渲染本地化标题并在非空 `detail` 时提供可展开与一键复制详情，禁字符串子串匹配。实时订阅流 `StreamMessage` 含显式关闭帧 `Closed { reason: StreamCloseReason }`（`shutdown | thread_deleted | lagged_resync_failed | channel_closed`）；前端缺口恢复维护有界事件缓冲（`512` 帧），并在快照追赶重放失败或可恢复关闭时按有界指数退避重订。
- **单一 IPC 入口**：`apps/desktop/ui/agent/bridge.ts` 为 `@tauri-apps/api` 唯一入口；禁业务 Store 叠加 `*Transport`/`*Deps` 透传层，禁生产代码保留测试钩子（`resetForTests`、`getToastSnapshot` 等）。

### 打包、驻留、进程树与退出

- **打包基线**：官方 NSIS 模板 + `bundle.windows.nsis.installerHooks`；纯桌面 `crate-type = ["rlib"]`；根 `Cargo.toml` 统一 `[profile.dev]`（`debug = "line-tables-only"`）、`[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`strip = "symbols"`、`panic = "unwind"`）与 `[workspace.dependencies]`；macOS `minimumSystemVersion: "12.0"`；Linux `.deb` 声明 `libayatana-appindicator3-1 | libappindicator3-1`；严格 CSP（`img-src 'self' data: blob: https:`，**严禁**放开 `http://localhost:*`/`127.0.0.1` 防本地服务 SSRF，外链 HTTPS 图片强制 `referrerPolicy="no-referrer"` 且在文档权衡提示词注入外泄面；`object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`）+ `build.removeUnusedCommands`。
- **OS 深链协议与四重安全防线**：接入官方 `tauri-plugin-deep-link` 并由 Rust 宿主独占处理（`capabilities/default.json` 严守最小权限，绝不向 WebView 暴露 `deep-link:*` 权限）；正式版在 `tauri.conf.json` 声明 `pamu` 协议前缀，开发版在 `tauri.dev.conf.json` 隔离为 `pamu-dev` 并在 Windows/Linux 调试态跳过系统级协议注册，杜绝开发调试覆盖已安装正式版处理器。冷启与运行期深链统一收敛至宿主有界单调 `peek`/`ack` 待处理队列（`MAX_PENDING_DEEP_LINKS = 16`，经 `shell_peek_pending_deep_link` / `shell_ack_pending_deep_link` 与 `pamu://deep-link-received` 交接，冷启深链自动绕过静默托盘/自启模式直弹主窗），仅开放三条显式路由：`workspace/open?path=<本地绝对路径>`、`thread/<uuid>`（直达已存在本地主线程，归档线程进只读预览，侧聊或不存在 UUID 仅非阻断提示）与 `new-thread?workspace=<uuid_or_abs_path>&prompt=<text>`（`MAX_DEEP_LINK_PROMPT_BYTES = 8192`，确认后仅预填输入框绝不自动提交）。全链路强制四重防线：① `stat` 前强拦截 UNC/SMB/设备命名空间与 `/net/` 路径、`..` 遍历、控制字符与 Unicode 双向伪装字符；② `workspace/open` 与 `new-thread` 必须经默认聚焦「取消」的确认弹窗（队列切换时每次重置焦点至「取消」，`new-thread` 预览截断至 `<= 240` 字符 / `4` 行并剥离双向控制字符）；③ 诊断日志强制剥离 `?query` 与 `#fragment`；④ 协议参数解析严格限定单一匹配前缀参数以阻断命令行参数注入。
- **日志、几何、启动容错与驻留**：`tauri-plugin-log` 轮转（1 活跃 + 9 归档，单文件 `5 MiB`、总量 `50 MiB`，保留结构化 `kv` 含 `detail`）+ 启动清 `> 7 d`；`single-instance` + 单一 `running` 标记；`panic_hook` 写独立 `crash.log`（`5 MiB × 2`）；Unix `RLIMIT_NOFILE <= 10,240`。首屏就绪超时（`20 s`）结合 `on_page_load` 阶段区分，开发态仅记警告日志，发布态保持窗口可见并提供非破坏性「重新加载界面 / 继续等待」选项（废除隐藏窗口与 `exit(1)` 自杀）。轻量几何持久化补显示器 `work_area` 夹紧（最小窗口 `600×480`）。原生系统托盘（Win/Linux 按 `closeToTray` 动态挂载/卸载，Linux 动态重检 `StatusNotifierWatcher` 且无托盘平滑降级；macOS 先退全屏再隐藏；退出与更新安装前显式 `remove_tray_by_id`）。开机自启统一经官方 `tauri-plugin-autostart` 由 Rust 宿主独占同步（`capabilities/default.json` 严守最小权限，绝不向 WebView 暴露 `autostart:*` 权限），登录项使用与 `productName` 一致的注册名并固定传入专属 `--autostart` 参数（macOS 采用 `MacosLauncher::LaunchAgent` 写入 `~/Library/LaunchAgents/` plist，经 `launchd` 拉起应用包内二进制且绝不唤起终端窗口），与 MCP 临时拉起的 `--background` 严格隔离：`--autostart` 在 `startMinimizedToTray` 开启时静默常驻并**禁用** 15 分钟无窗空闲自动退出（`--background` 保留既有 15 分钟空闲退出），同时施加跨平台防隐形僵尸进程守卫——Win/Linux 静默登录启动无条件尝试挂载系统托盘（即使 `closeToTray == false`），托盘不可用则自动回退立即显示主窗；macOS 静默登录启动保持 `ActivationPolicy::Regular` Dock 图标可达（隐藏初始窗口、点击 Dock 即刻激活主窗），绝不同时隐藏 Dock、托盘与主窗口；手动前台启动或二次前台单实例唤起自动绕过静默模式。Rust 包装 `tauri-plugin-notification`（1.0 点击激活主窗）；活跃轮次启用 `keepawake`（归零后 `60 s` 宽限）。独立 `uiFontSize`/`codeFontSize`/`terminalFontSize`（`10–36px`）、经严格字符白名单校验并在宿主冷启预绘脚本中以 `serde_json::to_string` 叠加 `<`/`>`/行分隔符安全转义注入的 `uiFontFamily`/`codeFontFamily`/`terminalFontFamily`（零注入风险与零首帧字体跳动）、全局默认代码自动换行 `codeWordWrap`、整页原生缩放 `uiZoomPercent`（`50–250%`，`Webview::set_zoom`）、全局 `outboundProxy`（`system|direct|custom` + 独立加密认证凭据 + 默认合并 `localhost,127.0.0.1,::1` 旁路，注入唯一共享 `reqwest::Client` 与子进程）及侧边栏实时状态圆点。
- **进程树与异步退出**：常规子进程统一经 `process-wrap`（Win `CREATE_SUSPENDED` + JobObject；Unix `KillOnDrop` + PGID）；CI 启用 `clippy::disallowed_methods` 禁裸 `Command::new`。后台任务与 `15 s` 退出屏障统一用 `tokio-util`（`CancellationToken` + `TaskTracker`），并辅以独立 OS 线程 `pamu-exit-watchdog` 超时兜底（防 Tokio worker 饥饿/死锁）；禁静默吞锁中毒；单一摘要退出确认弹窗 + Win `WM_QUERYENDSESSION` 快速结算。

### 标准件与前端收敛

- **Rust 标准件**：`tauri-plugin-autostart`、`tauri-plugin-deep-link`、`tauri-plugin-dialog`、`tauri-plugin-opener`、`rusqlite`、`semver`、`tempfile`、`jiff`、`vte`、`which`、`lru`、`ignore`、`grep-searcher`、`notify-debouncer-full`、`tokio-util`（含 `codec`）、`tokio-stream`、`r2d2_sqlite`、`chacha20poly1305`、`shlex`、`dunce`、`aho-corasick`、`regex`、`dirs`、`nucleo-matcher`。
- **前端栈收敛**：保留 `motion`、`es-toolkit`（`Mutex`/`Semaphore`/`Queue`/`isEqual`/`clamp`）、`cn`、`lru-cache`（Zustand 用 `upsertLruRecord`）、懒加载 `recharts`、`@tanstack/react-virtual`（整轮虚拟行与文件树）、`@base-ui/react`（含 Toast 与 `Mod+K` 命令面板）、`react-error-boundary`、`@leeoniya/ufuzzy`。`ui/features/` 收敛为 9 业务域 + `shell/` 唯一装配根，`biome.json` 与 `scripts/check-repo-invariants.ts` 守分层、零循环与禁兄弟域互引，零模块导入期 `.subscribe()` 与全局可变回调表。

## Rejected & Trade-offs

- **Rejected**: 分叉 `tauri.nsi`；第二 WebView 托盘面板；`rfd`、`open`、`tauri-plugin-window-state`、`sonner`、`cmdk`、`p-queue`、`@legendapp/list/react`、`react-aria-components`、`ansi-to-react`、`@internationalized/date`、闲置 `@xyflow/react`（P2 再引）、手工复制 DTO / 独立模拟后端（`apps/desktop/ui/agent/transport.ts` 仅保留作窄类型化 `bindCommand` 测试覆写接缝）。
- **Trade-off**: 无前端第二套模拟后端，开发验收走 `mise run tauri:dev`，单测于唯一窄接缝注入响应。
