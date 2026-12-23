# 架构决策记录（ADR）

本目录按编号顺序汇总 Pamu 的架构决策记录（ADR 0001–ADR 0019）。

- [ADR 0001 · Agent CLI 发现优先与原渠道命令引导](0001-use-user-agent-cli.md)
- [ADR 0002 · 原生集成 Provider 与通用 ACP 接入](0002-two-track-provider-access.md)
- [ADR 0003 · 本地数据所有权与版本保护](0003-local-data-ownership.md)：单一数据库基线、句柄归属与关闭、当前设置版本与原文件保护。
- [ADR 0004 · 轮次项合批流式持久化与工具输出上界分层](0004-batched-turn-items-and-bounded-tool-output.md)
- [ADR 0005 · 线程硬删除、FTS5 检索与有界草稿持久化](0005-thread-storage-fts5-and-quota.md)
- [ADR 0006 · 轮次附件受管存储、权限模式与同工作区写租约](0006-composer-attachments-permissions-and-write-lease.md)
- [ADR 0007 · 工作区文件边界、本机 Git CLI 协同与统一 CodeView 只读预览](0007-workspace-browser-and-local-git.md)
- [ADR 0008 · Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界](0008-integrated-terminal-pty-and-backpressure.md)
- [ADR 0009 · 离线脱敏诊断包、三平台签名门禁与 Tauri v2 自动更新](0009-diagnostic-bundle-signing-and-updater.md)
- [ADR 0010 · 桌面 IPC 单源契约、统一命令入口与结构化失败协议](0010-desktop-ipc-contracts-and-failure-protocol.md)
- [ADR 0011 · 受管 Worktree 单一事实源、执行根目录寻址与并发写隔离](0011-managed-worktree-isolation-and-execution-root.md)
- [ADR 0012 · 工作区检查点、隐藏 Git Ref 捕获与安全文件恢复](0012-workspace-checkpoints-and-file-restore.md)
- [ADR 0013 · Git 远端交付、PR 审查检查与关联线程](0013-git-remote-delivery-and-pull-request-review.md)
- [ADR 0014 · 原生会话进阶操作、单活跃绑定与单向确定性交接](0014-native-session-operations-and-provider-handoff.md)
- [ADR 0015 · 工作区规则技能发现、摘要信任门禁与原生直传外部 MCP](0015-workspace-extensions-trust-and-external-mcp.md)
- [ADR 0016 · 应用内用量统计、动态模型定价与带内限流状态](0016-usage-telemetry-pricing-and-runtime-status.md)
- [ADR 0017 · 完整退出屏障、SQLite 一致性快照与最小权限卸载边界](0017-complete-exit-recovery-and-uninstall.md)：快照目标保护与准备、安全点容量与保留、隔离回退、数据设置、冷替换、重置与卸载所有权。
- [ADR 0018 · CI 流水线、静态门禁与多语言工具链标准化](0018-ci-gates-and-toolchain-standardization.md)：`mise` 单源工具链与任务编排、编译器与标准静态门禁栈、跨端 IPC 契约校验、CI 治理与显式资源上界。
- [ADR 0019 · 底层平台模块、桌面宿主单容器与 Runtime 零阻塞锁不变量](0019-platform-layer-desktop-host-and-state-lock.md)：`core/platform` 消除依赖倒置、`DesktopHost` 单容器、`Mutex<State>` 零阻塞 I/O、共享异步 `GitCli` 与取消安全帧解析。
