# Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界

状态：已修订（精简三层 Ack 重放放大，按活跃 PTY 计并发，放开终端协作能力边界）

集成交互式 PTY 终端须同时满足跨工作区切回保活、高频输出不阻塞对话流、容量与并发上界显形、退出码可见以及关闭终端与应用退出时零孤儿进程，并支持代码路径直达与分屏搜索协作。

因此确立三项跨层架构决策：

- **Rust 侧独占 `终端会话` 生命周期与进程树回收**：
  - 在与 Tauri 解耦的 `core/runtime/src/terminal/` 中基于 Rust `portable-pty` 管理全部 PTY 会话（状态机为 `starting | running | exited(exitCode, exitSignal) | error`），前端仅作为纯视图按需 `attach` / `detach`，不将 PTY 生命周期绑定在 React 组件挂载期；
  - `终端会话` 按工作区与执行根目录归属并经 `工作区路径边界` 校验启动 `cwd`，显式操作不受 Agent `写租约` 阻塞；并发上限为每 `执行根目录` 最多 **4 个活跃运行中 PTY**（不将已退出标签计入并发配额）、全局最多 **8 个**活跃 PTY（超限拒收并提示，绝不自动终止旧终端），单次写入上限 **64 KiB**；
  - 全部 PTY 子进程通过 `ManagedProcessGuard` 纳入 OS 校验的进程树回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），并在统一退出屏障（ADR 0017）中随活跃会话确认与 15 秒总预算全量回收。
- **有界内存滚动缓冲、读端背压与轻量化尾部重同步**：
  - Rust 侧为每条 `终端会话` 维护纯内存环形滚动历史（不落 SQLite 或磁盘，重启后按需显式新建，遵守 ADR 0003），上限为 **10,000 行**或 **4 MiB** UTF-8 先到即淘汰最旧输出；统一使用 `vte` 解析状态裁剪并对齐 UTF-8 码点边界，取代手写多态转义扫描；
  - 废除跨三层 IPC 的 32 KiB/16 ms 信用 Ack 扣减与 256 KiB 溢出触发 4 MiB 全量重放的放大机制，改用 PTY 读线程轻量高/低水位背压控制高频输出，避免阻塞对话流；慢消费断线重连仅重放有界尾部快照（**128 KiB**），重放期间屏蔽 `onData` 回写，防止历史设备查询序列向活跃提示符写入乱码。
- **基于 `@xterm/xterm` 的纯视图协作与输入法让位**：
  - 渲染层采用 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links` + `@xterm/addon-search` + `@xterm/addon-unicode11`（按需评估 `@xterm/addon-webgl`，不引入额外的自研 WASM 终端渲染器），终端配色与 ANSI 16 色统一收口至 `apps/desktop/ui/App.css` 语义令牌；
  - 放开实用协作边界：支持终端内搜索（`Ctrl/Cmd+F`）、文件路径 `:line:col` 点击直达只读代码预览定位行或外部 IDE 打开、终端选区一键引用至输入框及终端分屏；拖拽调整尺寸采用节流去重与串行 resize IPC，遵循全局快捷键的 IME 组合输入让位规则（`isComposing || keyCode === 229`）。

## 权衡与后果

- 选用 Rust `portable-pty` 替代社区轻量插件封装避免了耦合前端生命周期、放开无门禁执行权及丢失 Worktree 拆除闸门与退出屏障联动，并使 `core/runtime/tests/` 可直接针对真实 PTY 验证容量上界、退出码与进程树回收；代价是 Windows ConPTY 与 Unix PTY 的退出码及中断差异须在 Rust 封装层统一吸收。
- 取消三层跨 IPC 信用 Ack 并将重连重放收敛为 128 KiB 尾部快照后，彻底消除高频日志下 16 倍数据放大导致的卡顿；代价是慢消费重连瞬间前端仅保留最近 128 KiB 尾部输出。
- 默认终端 Shell 采用「`PAMU_TERMINAL_SHELL` 环境变量 > `settings.json` 可选 `terminalShell` > 平台自动探测」三级解析，兼顾开箱即用与用户自选 Shell。
- 终端输出仅驻留宿主运行期内存而不跨重启持久化，简化了存储与隐私边界，并由统一退出屏障防止误关正在运行的交互任务。
