# ADR 0008 · Rust 托管终端会话、背压重同步与 xterm.js 纯视图

- **Status**: Revised
- **Scope**: `core/runtime/src/terminal/`、`apps/desktop/ui/features/terminal/`
- **Context**: PTY 须脱离 React 挂载期保活，高频输出不阻塞对话流，退出零孤儿进程。

## Decision & Invariants

- **Rust 独占生命周期**：`portable-pty` 状态机（`starting | running | exited(exitCode, exitSignal) | error`）；`cwd` 经工作区路径边界校验，不受 Agent 写租约阻塞。默认 Shell 优先级：`PAMU_TERMINAL_SHELL` > `settings.terminalShell` > 平台探测。
- **并发与进程树**：不设单执行根目录硬上限，全局活跃 PTY 保护水位为 **64 个**（已退出不计，超限拒收不杀旧会话）；单次写入 `<= 64 KiB`。退出结算期经 `ManagedProcessGuard`（Win `KILL_ON_JOB_CLOSE` JobObject / Unix 独立 PGID）在 15s 预算内优雅回收全部 PTY 与进程树（零孤儿），但空闲或运行中的终端会话**不触发退出或更新确认弹窗，也不阻塞受管 Worktree 删除**。
- **内存滚动与尾部重连**：纯内存环形缓冲（不落盘），上限 **10,000 行**或 **4 MiB UTF-8** 先到淘汰最旧，经 `vte` 解析裁剪并保 UTF-8 码点边界。PTY 读线程采用高低水位背压；慢消费重连仅重放 **128 KiB** 尾部快照且期间屏蔽 `onData` 回写（防历史设备查询乱码）。
- **`@xterm/xterm` 纯视图**：配合 `addon-fit`/`addon-web-links`/`addon-search`/`addon-unicode11`，配色与 ANSI 16 收口 `apps/desktop/ui/App.css`。支持搜索（`Mod+F`）、`:line:col` 跳转、选区引用至输入框与分屏；resize 节流去重串行，遵循 IME 让位（`isComposing || keyCode === 229`）。

## Rejected & Trade-offs

- **Rejected**: 跨三层 IPC 信用 Ack 扣减与 4 MiB 全量重放；自研 WASM 渲染器；终端历史落 SQLite。
- **Trade-off**: 慢消费重连瞬间仅保留最近 128 KiB 尾部；输出不跨重启持久化；须吸收 ConPTY 与 Unix PTY 差异。
