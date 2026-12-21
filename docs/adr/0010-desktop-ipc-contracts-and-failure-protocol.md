# 桌面 IPC 单源契约、统一命令入口与结构化失败协议

状态：已修订

## 背景

随工作区、Git、终端、诊断包与更新能力扩展，手工复制跨层契约、重复窗口守卫、字符串报错与外围自研轮子叠加成为主要维护负担。

## 决策

- **Rust 单源契约（`@pamu/contracts`）**：Runtime DTO、宿主 DTO、容量与限额常量及 IPC 事件名均以 Rust 为唯一事实源，经 `ts-rs` 生成至 `@pamu/contracts`（运行时生成物直接引用共享契约，barrel 为 `export *`）并纳入 CI 自动比对；前端禁止手写 DTO、导出名单或镜像常量。
- **统一命令入口与结构化失败**：模块经统一提取器默认强制主窗口守卫，分片注册并于 `apps/desktop/src-tauri/src/lib.rs` 汇总。后端各子系统维护稳定 `命令失败码`，跨 IPC 返回含 `命令失败码`、`Pamu 错误编号` 与脱敏兜底提示的信封；`apps/desktop/ui/agent/` 在边界集中解码一次，业务层按码分支（交互与高频业务限制码经 i18n 输出中英文，底层偶发故障直接展示兜底提示与错误编号），禁止文案子串匹配。
- **纯桌面单一适配器边界**：`apps/desktop/ui/agent/` 为 `@tauri-apps/api` 唯一入口；不引入 RC 阶段 `tauri-specta`。宿主统一使用原生 `generate_handler![]` + `MainWindow` 提取器（无 `CommandFragment` 宏路由与重复 `MAIN_WINDOW` 校验）；前端收敛为强类型 `bridge.ts`（`invokeCommand` / `listenEvent`，边界单次校验，内部信任契约）。非桌面 WebView 环境在最外层直接提示桌面端运行；单测在 `bridge.ts` 窄接口按用例注入响应，无全局可变模拟后台，生产构建零测试桩。
- **打包与构建基线**：采用 Tauri 2 官方 NSIS 模板 + `bundle.windows.nsis.installerHooks`（不分叉 `tauri.nsi`）；纯桌面目标设 `crate-type = ["rlib"]`（无 `staticlib`/`cdylib`）并关闭冗余 doctest 与 bin 测试目标；根 `Cargo.toml` 统一维护 `[profile.dev]`（`debug = "line-tables-only"`）、`[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`strip = "symbols"`、`panic = "unwind"`）与 `[workspace.dependencies]`；声明 macOS `minimumSystemVersion: "12.0"` 并启用 `build.removeUnusedCommands`。
- **日志、崩溃、窗口与驻留**：复用 `tauri-plugin-log` 轮转（5 MiB × 9）与启动一次性 7 天过期清理（收敛为 `single-instance` + 单一 `running` 标记，无 `pamu-log.lock`/`agent.lock`）。`panic_hook` 写独立轮转 `crash.log`（5 MiB × 2）；Unix 启动提额 `RLIMIT_NOFILE` 至 10,240。保留轻量自研窗口几何持久化并补齐显示器工作区整体夹紧（不用 `tauri-plugin-window-state`）。启用原生系统托盘菜单（Win/Linux 受 `closeToTray` 控制且按需探测降级，macOS 先退全屏再隐藏，就地更新文本，无第二 WebView 托盘面板）；经 Rust 包装 `tauri-plugin-notification`（1.0 保证点击激活主窗，跨端精准跳线程留待后续验证）；活跃轮次启用 `keepawake`（归零后保留 60 秒宽限）。支持独立字号（`uiFontSize` / `codeFontSize` 12–20px，仅改根 CSS 变量）、快捷键整页原生缩放 `uiZoomPercent`（`Ctrl+=`/`-`/`0` 经 `Webview::set_zoom` 持久化）、全局出站代理（`system` / `direct` / `custom` + `NO_PROXY` 注入唯一共享 `reqwest::Client` 与子进程环境）及侧边栏线程运行/待审批/未读完成状态圆点。
- **进程树、异步托管与退出**：常规子进程统一接入 `process-wrap = "11.1.0"`（Windows `CREATE_SUSPENDED` + JobObject 根治孙子进程逃逸竞态；Unix `KillOnDrop` + 独立进程组），CI 启用 `clippy::disallowed_methods` 禁裸 `std::process::Command::new` / `tokio::process::Command::new`。后台协程与 15 秒退出停机统一用 `tokio-util`（`CancellationToken` + `TaskTracker`），无裸退出看门狗线程与不可取消轮询；消灭静默吞锁中毒（显式 Fail-Fast）。前端合并为单一摘要退出确认弹窗，补齐 Windows `WM_QUERYENDSESSION` 快速结算。
- **共享标准件**：移除 `rfd`（统一 `tauri-plugin-dialog`）；采用 `semver`、`tempfile`、单一时间库 `jiff`、`vte`、`which`、`lru`、`ignore`、`grep-searcher`、`notify-debouncer-full`、`tokio-util`、`r2d2_sqlite`、`chacha20poly1305`（1.1 回收站 `trash`）；保留本机 `git` CLI、`tauri-plugin-opener`（不引入裸 `open` crate）与宿主解耦的 `rusqlite`。
- **前端栈收敛与依赖防线**：保留 `@xyflow/react`、`motion`、`es-toolkit`、`cn`（配合 Tailwind v4 `@theme` 将 `--text-{xs..3xl}` 绑至 `--ui-font-size`）与 `recharts`（经 shadcn `chart` 懒加载，不进冷启动主包）；卸载 CodeMirror 6、`@internationalized/date`、`ansi-to-react`（已由 Rust `vte` 替代）及 `react-aria-components`（文件树用 `@tanstack/react-virtual` + ARIA `role="tree"`；无头组件与虚拟化分别统一至 `@base-ui/react` 与 `@tanstack/react-virtual`）。用 `@base-ui/react/toast`（配启动缓冲队列，不引入 `sonner`）替代 `noticeStore` 与顶部错误横幅；基于 `@base-ui/react` 实现统一 `Mod+K` 命令面板（不引入 `cmdk`）；时间线保留 `@tanstack/react-virtual` 按整轮虚拟行简化滚动锚定（不引入 `@legendapp/list/react`）。`ui/features/*` 收敛为 ~8 个业务域 + `shell/` 唯一装配根，清除全局可变回调注册表，`scripts/check-structure.mjs` 禁止同级业务域横向互引。

## 权衡

- **收益**：新增跨层命令的契约、常量、事件名、主窗口守卫与错误编号由单源机制自动保障，CI 拦截漂移；放弃 NSIS 分叉、第二 WebView 托盘与底层轮子，借助 `process-wrap` 与 `work_area` 夹紧根治子进程逃逸与跨屏遮挡。
- **代价**：无前端第二套模拟后端，开发态界面验收统一在 `bun run tauri dev` 进行（单测经窄接口按用例注入，消除串扰并缩减包体积）。
