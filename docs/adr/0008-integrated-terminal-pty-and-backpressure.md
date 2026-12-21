# Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界

状态：已修订

## 背景

集成 PTY 终端需跨工作区切回保活、高频输出不阻塞对话流、容量与并发有界、退出码可见、关闭与退出时零孤儿进程，并支持路径直达与分屏搜索协作。

## 决策

- **Rust 侧独占生命周期**：`core/runtime/src/terminal/` 基于 `portable-pty` 管理 PTY 状态机（`starting | running | exited(exitCode, exitSignal) | error`），前端仅作纯视图 `attach`/`detach`，不将生命周期绑定在 React 挂载期。会话按工作区与执行根目录归属，`cwd` 经工作区路径边界校验，不受 Agent 写租约阻塞。默认 Shell 优先级：`PAMU_TERMINAL_SHELL` > `settings.json` 可选 `terminalShell` > 平台自动探测。
- **并发与进程树上界**：每执行根目录最多 **4 个活跃运行中 PTY**（已退出标签不计配额），全局最多 **8 个**活跃 PTY（超限拒收提示，不自动终止旧终端）；单次写入上限 **64 KiB**。子进程经 `ManagedProcessGuard` 回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），并纳入统一退出屏障（ADR 0017，15 秒总预算）。
- **有界内存缓冲与轻量尾部重同步**：纯内存环形滚动历史（不落 SQLite 或磁盘，遵守 ADR 0003），上限 **10,000 行**或 **4 MiB UTF-8** 先到即淘汰最旧，经 `vte` 解析裁剪并对齐 UTF-8 码点边界。不设跨三层 IPC 信用 Ack 扣减或 4 MiB 全量重放；PTY 读线程以高/低水位背压控制高频输出，慢消费断线重连仅重放 **128 KiB** 尾部快照且期间屏蔽 `onData` 回写（防历史设备查询序列向提示符写入乱码）。
- **`@xterm/xterm` 纯视图协作**：采用 `@xterm/xterm` + `addon-fit` / `addon-web-links` / `addon-search` / `addon-unicode11`（按需评估 `addon-webgl`，不自研 WASM 渲染器），配色与 ANSI 16 色收口 `apps/desktop/ui/App.css`。支持终端内搜索（`Ctrl/Cmd+F`）、路径 `:line:col` 点击直达只读预览或外部 IDE、选区一键引用至输入框与分屏；resize 节流去重并串行发送，遵循 IME 让位规则（`isComposing || keyCode === 229`）。

## 权衡

- **收益**：脱离前端生命周期，支持真实 PTY 集成测试与 Worktree 拆除/退出屏障联动；消除高频日志 16 倍重放放大，简化存储与隐私边界。
- **代价**：须在 Rust 封装层统一吸收 Windows ConPTY 与 Unix PTY 的退出码及中断差异；慢消费重连瞬间仅保留最近 128 KiB 尾部输出；终端输出不跨重启持久化。
