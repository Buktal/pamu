# ADR 0008 · Rust 托管终端会话、背压重同步与 xterm.js DOM 宿主保活

- **Status**: Revised
- **Scope**: `core/runtime/src/terminal/`、`apps/desktop/ui/features/terminal/`、`apps/desktop/ui/features/settings/general/TerminalShellSettingRow.tsx`
- **Context**: 终端会话 PTY 须脱离 React 挂载期保活，高频输出不阻塞对话流，页签切换与分屏重排零重建、零历史腰斩，退出零孤儿进程。

## Decision & Invariants

- **Rust 独占生命周期与跨平台启动**：`portable-pty` 状态机（`starting | running | exited(exitCode, exitSignal) | error`）；`cwd` 经工作区路径边界校验，不受 Agent 写租约阻塞。默认 Shell 优先级：`PAMU_TERMINAL_SHELL` > `settings.terminalShell` > 平台探测，设置页同步提供原生路径选择器（`shell_pick_terminal_shell`）。仅在 Unix 上对白名单 POSIX Shell（`sh`、`bash`、`zsh`、`dash`、`ksh`）补充 `-l` 登录参数，并安全注入 UTF-8 环境（保留已有 UTF-8 区域设置，仅在缺失或裸 `C`/`POSIX` 时按平台回落至 Linux `C.UTF-8` 或 macOS `en_US.UTF-8` + `LC_CTYPE=UTF-8`，同时移除 `LC_ALL=C`/`POSIX` 压制）。Windows ConPTY 初始 DSR（`\x1b[6n`）过滤器仅在启动阶段应答一次，并在收到首个正常非空白可打印输出或 `1 s` 短超时后永久解除，避免误吞后续交互式 TUI 光标查询。
- **并发、乐观关闭与进程树**：不设单执行根目录硬上限，全局活跃 PTY 保护水位为 **64 个**（已退出不计，超限拒收不杀旧会话）；后端单次写入 `<= 64 KiB`。关闭终端会话页签时前端立即乐观移除界面视图、释放宿主注册表条目并后台追踪 `close` 回收；回收完成前仍在终止中的活跃 PTY 虽不再由 `list` 返回，但**仍计入全局 64 个活跃槽位上限**直至进程树回收完成，且退出结算期经 `ManagedProcessGuard`（Win `KILL_ON_JOB_CLOSE` JobObject / Unix 独立 PGID）在 15s 预算内等待并回收全部活跃与在途关闭 PTY（零孤儿）。空闲或运行中的终端会话**不触发退出或更新确认弹窗，也不阻塞受管 Worktree 删除**。
- **内存滚动、背压锁存与尾部重连**：纯内存环形缓冲（不落盘），上限 **10,000 行**或 **4 MiB UTF-8** 先到淘汰最旧，经 `vte` 解析裁剪并保 UTF-8 码点边界。PTY 读线程采用高低水位背压；后端慢消费队列发出 `ResyncRequired` 后即进入**锁存态**，停止推送后续脏输出且不再计入读背压，直至前端断开重连替换订阅。重连仅重放 **128 KiB** 尾部快照；快照重放期间继续屏蔽 xterm 自动设备查询回写，但**直通 `\x03` / `\x04` / `\x1a` 中断控制字符**，确保失控进程可随时打断。
- **原生粘贴与安全切片写入**：快捷键与右键粘贴统一走 `term.paste(text)` 保留 Bracketed Paste 语义；前端输入写入器按 UTF-8 码点与 ESC/VT 转义序列安全边界串行切片（每片 `<= 64 KiB`）；发送中途按下 `Ctrl+C`（`\x03`）或 `Ctrl+D`（`\x04`）时立即清空剩余队列，若已发出 `\x1b[200~` 未闭合则先补发 `\x1b[201~` 再转发中断字节，防止远端终端卡死在粘贴模式。
- **`@xterm/xterm` 模块级 DOM 宿主保活**：配合 `addon-fit`/`addon-web-links`/`addon-search`/`addon-unicode11`，配色与 ANSI 16 收口 `apps/desktop/ui/App.css`。终端实例与 DOM 宿主由按 `terminalId` 索引的有界模块级注册表托管（上限 `MAX_TERMINAL_HOST_ENTRIES = 64`，超限时按 LRU 优先淘汰最旧后台暂存宿主），在切换终端会话页签、折叠/展开抽屉及切换单屏/水平/垂直分屏时复用同一实例与 DOM 宿主，**零重建、零滚动历史截断**。宿主移入后台不可见暂存容器前暂停 `ResizeObserver` 防止 `0x0` 异常缩放，切回可见槽位后恢复监听并调用 `requestFit()` 同步尺寸；会话关闭、裁剪或淘汰时彻底释放。
- **交互与平台细节**：Windows 端构造 xterm 时传入 `windowsPty: { backend: "conpty", buildNumber }`（`buildNumber` 由宿主经 `RtlGetVersion` 随 `HostInfo` 提供）；`Ctrl+C` 复制选区后自动调用 `clearSelection()`；resize 节流去重串行，遵循 IME 让位（`isComposing || keyCode === 229`）；`SetupTerminalModal` 运行期间禁止遮罩点击与 `Esc` 误关，并在启动 PTY 前先测量有效行列尺寸。

## Rejected & Trade-offs

- **Rejected**: 跨三层 IPC 信用 Ack 扣减与 4 MiB 全量重放；自研 WASM 渲染器；终端历史落 SQLite；在无界 DOM 缓存中永久驻留已关闭终端实例。
- **Trade-off**: 慢消费重连瞬间仅保留最近 128 KiB 尾部；输出不跨重启持久化；极端多开（> 64 后台暂存终端）时按 LRU 淘汰最旧暂存宿主并在切回时从尾部快照恢复；须吸收 ConPTY 与 Unix PTY 差异。
