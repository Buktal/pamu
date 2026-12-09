# Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界

状态：已接受（衔接 ADR 0003、ADR 0006 与 ADR 0007，并发作用域由 ADR 0011 细化至执行根目录）

集成交互式 PTY 终端须同时满足跨工作区切回保活、高频输出不阻塞对话流、容量与并发上界显形、退出码可见以及关闭终端与应用退出时零孤儿进程。

因此确立三项跨层架构决策：

- **Rust 侧独占 `终端会话` 生命周期与进程树回收**：
  - 在与 Tauri 解耦的 `core/runtime/src/terminal/` 中基于 Rust `portable-pty` 管理全部 PTY 会话（状态机为 `starting | running | exited(exitCode, exitSignal) | error`），前端仅作为纯视图按需 `attach` / `detach`，不将 PTY 生命周期绑定在 React 组件挂载期；
  - `终端会话` 按工作区与执行根目录归属并经 `工作区路径边界` 校验启动 `cwd`，显式操作不受 Agent `写租约` 阻塞；强制实施显式并发上限（每执行根目录最多 **4 个**`终端会话`、全局最多 **8 个**活跃 PTY，超限拒收并提示，绝不自动终止旧终端）与单次写入上限 **64 KiB**；
  - 全部 PTY 子进程通过 `ManagedProcessGuard` 纳入 OS 校验的进程树回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），并在统一退出屏障（ADR 0017）中随活跃会话确认与 15 秒总预算全量回收。
- **有界纯内存滚动缓冲与慢消费溢出重同步**：
  - Rust 侧为每条 `终端会话` 维护纯内存环形滚动历史（不落 SQLite 或磁盘，重启后按需显式新建，遵守 ADR 0003），上限为 **10,000 行**或 **4 MiB** UTF-8 先到即淘汰最旧输出，裁剪时对齐 UTF-8 码点边界并跳过被切开的 CSI/OSC 控制序列；
  - 独立读线程按微批（约 4–8 ms）合并 PTY 输出；单订阅者输出队列设 **256 KiB** 未决上限，慢消费触发溢出时清空积压并通知前端进入重连态拉取最新快照重同步，确保终端高频输出不拖慢 Agent 对话流或耗尽 WebView 内存；前端重放快照期间屏蔽 `onData` 回写，防止历史设备查询序列向活跃提示符写入乱码。
- **基于 `@xterm/xterm` 的纯视图边界与输入法让位**：
  - 渲染层采用 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links`（不引入额外的自研 WASM 终端渲染器），终端配色与 ANSI 16 色统一收口至 `apps/desktop/ui/App.css` 语义令牌；
  - 拖拽调整尺寸采用节流去重与串行 resize IPC，遵循全局快捷键的 IME 组合输入让位规则（`isComposing || keyCode === 229`），不预先引入针对旧版渲染器的兼容补丁。

## 权衡与后果

- 选用 Rust `portable-pty` 替代 `node-pty` 避免了跨平台 Node 原生插件打包与 ABI 维护成本，并使 `core/runtime/tests/` 可直接针对真实 PTY 验证容量上界、退出码与进程树回收；代价是 Windows ConPTY 与 Unix PTY 的退出码及中断差异须在 Rust 封装层统一吸收。
- 默认终端 Shell 采用「`PAMU_TERMINAL_SHELL` 环境变量 > `settings.json` 可选 `terminalShell` > 平台自动探测」三级解析，兼顾开箱即用与用户自选 Shell。
- 终端输出仅驻留宿主运行期内存而不跨重启持久化，简化了存储与隐私边界，并由统一退出屏障防止误关正在运行的交互任务。
