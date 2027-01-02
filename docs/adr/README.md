# 架构决策记录（ADR 0001–0021）

AI 决策路由表：按触发域直达对应 ADR；仅加载与当前改动边界匹配的条目。

- [ADR 0001 · CLI 发现优先与原渠道命令引导](0001-use-user-agent-cli.md) — **触发域**：`PATH` 探测、Windows 执行别名过滤、ACP Registry 离线缓存、安装/升级/卸载引导、实例移除
- [ADR 0002 · 原生集成 Provider 与通用 ACP](0002-two-track-provider-access.md) — **触发域**：`instanceId` 路由、5 家原生适配器、Antigravity Flavor、通用 ACP、`ProviderCapabilities`、API Key/Base URL 预设
- [ADR 0003 · 本地数据所有权与版本保护](0003-local-data-ownership.md) — **触发域**：`agent.sqlite3` PRAGMA/读写分离、`settings.json` v1、`secrets.enc`/`keyring`/`SecretBatchPatch`、高版本拒开、`thread_drafts`、`thread_queued_followups`
- [ADR 0004 · 合批流式持久化与工具输出上界](0004-batched-turn-items-and-bounded-tool-output.md) — **触发域**：`ThreadEvent` 合批、Rust `vte` ANSI 解析、`ThreadSnapshot` 预览、`get_turn_item_detail`、Shiki Worker 池、Markdown/Mermaid
- [ADR 0005 · 硬删除、FTS5 检索与有界草稿](0005-thread-storage-fts5-and-quota.md) — **触发域**：线程硬删除、`incremental_vacuum`、FTS5 `trigram` 触发器、短词扫描、`ordinal` 分页、无 1 GiB 硬配额锁死
- [ADR 0006 · 附件存储、权限模式与并发执行边界](0006-composer-attachments-permissions-and-write-lease.md) — **触发域**：两阶段附件、`PermissionMode`（`read_only`–`full_access`）、`WorkspaceCommandRule` 命令规则引擎、同执行根目录多线程并发、零弹窗 `full_access`、Lexical 单对话编辑器与中文 IME、非阻断 `@` 工作区引用
- [ADR 0007 · 文件边界、本机 Git、CodeView 预览与轻量编辑](0007-workspace-browser-and-local-git.md) — **触发域**：`ignore`/`grep-searcher`、Windows WSL2 命名空间白名单与 9P 兼容、只读外指 symlink/junction 放行与显式只读 `.git`、本地 HTML/Markdown 预览边界、只读预览 LRU、CodeMirror 6 轻量内联编辑（CAS 原子写）、文件树新建/重命名/回收站与 `trash_unavailable` 永久删除确认、本机 `git` CLI（`LANGUAGE=C`/`LC_MESSAGES=C`、进程短串行、`git log`/`--amend`/删分支）、`notify-debouncer-full`（`follow_symlinks(false)` 与单目录局部跳过）、`<CodeView>`
- [ADR 0008 · 托管 PTY 终端与 DOM 宿主保活](0008-integrated-terminal-pty-and-backpressure.md) — **触发域**：`portable-pty` 状态机、全局 `64` 槽位（含乐观关闭在途回收）、空闲 PTY 不阻塞退出与删除、JobObject/PGID、`vte` 滚动缓冲、背压锁存与 128 KiB 重连、`@xterm/xterm` 模块级 DOM 宿主注册表与原生切片粘贴
- [ADR 0009 · 诊断包、签名门禁与自动更新](0009-diagnostic-bundle-signing-and-updater.md) — **触发域**：离线 `.zip` 诊断包、`tokenize_cli_args` 脱敏、`tauri-plugin-updater`、Ed25519 验签、撤回复核、`.deb`/`.AppImage`、OS 签名开关
- [ADR 0010 · IPC 单源契约、命令前缀与宿主栈](0010-desktop-ipc-contracts-and-failure-protocol.md) — **触发域**：`tauri-specta`、`@pamu/contracts`、`shell_*`/`agent_*`、`MainWindow`、`bridge.ts`、NSIS/CSP/托盘/通知/代理、`pamu://` 深链、`tauri-plugin-autostart`、自定义 CA 与细分字体、`process-wrap`、9 域前端隔离
- [ADR 0011 · 受管 Worktree 与执行根目录](0011-managed-worktree-isolation-and-execution-root.md) — **触发域**：`ExecutionRoot`、`threads.worktree_path`、`git worktree list`、两级布局、PR/MR 受控 `git fetch` 检出与分支防碰撞、`.worktreeinclude`、Worktree Setup 一次性自动运行偏好、删 Worktree 自动关闭终端与 Windows junction 安全拆除
- [ADR 0012 · 工作区检查点与安全恢复](0012-workspace-checkpoints-and-file-restore.md) — **触发域**：隐藏 ref `refs/pamu/checkpoints/...`、临时 index 预热、短原子恢复锁与 `send_turn` 拦截、统一回退、冲突分级、TOCTOU 复核、`pre-restore` 自动回滚
- [ADR 0013 · Git 远端交付与多平台 PR/MR 审查](0013-git-remote-delivery-and-pull-request-review.md) — **触发域**：`GitStatusSummary`、受控推送、`GitPushFailureKind`、`PullRequestProviderRegistry`、`GitHubCliProvider`/`gh`、`GitLabCliProvider`/`glab`、自建域名消歧、子桥接流水线、CI 分组去重、PR/MR 编号与链接受控检出及自动关联、`thread_pull_requests`
- [ADR 0014 · 会话进阶操作、驻留游标与增量交接](0014-native-session-operations-and-provider-handoff.md) — **触发域**：`thread_session_cursors`、`A → B → A` `delta_resume`、`TurnInput.handoff_context`、`/compact`、分叉、安全导入、`TurnItem::SubagentSummary`、侧聊继承父权限且可自由切换
- [ADR 0015 · 规则技能发现、规范技能总库同步、原生项目配置透传与外部 MCP](0015-workspace-extensions-trust-and-external-mcp.md) — **触发域**：只读规则、技能发现与防自重复、`.agents/skills` 规范总库本地导入、远端技能目录检索与归档安装、跨 CLI 同步、内容哈希归属守卫与回收站卸载、`disabledUserSkills`、默认透传原生项目配置与 Hooks、`.mcp.json`、原生直传 MCP、工作区/全局 MCP 故障隔离、OpenCode `ServerKey`、`rmcp` 探活
- [ADR 0016 · 单源用量、动态定价与配额](0016-usage-telemetry-pricing-and-runtime-status.md) — **触发域**：`usage_records`、`models.dev` 纳美元定价、自定义模型定价覆写、`costMultiplierBps` 实例倍率、`CostConfidence`、`usage_daily_rollups`、范围索引、带内与按需零 Token `quota_windows` 刷新
- [ADR 0017 · 退出屏障、快照灾备与卸载边界](0017-complete-exit-recovery-and-uninstall.md) — **触发域**：`ExitCoordinator`（退出确认不含空闲终端、短时 Git 写与定时任务等待）、`rusqlite::backup`、18 张基线表校验、冷替换、启动损坏/锁冲突原生弹窗、`hooks.nsi` 保留 `worktrees/`
- [ADR 0018 · CI 门禁与多语言工具链](0018-ci-gates-and-toolchain-standardization.md) — **触发域**：`mise --affected`/Clippy/Biome/`ast-grep`/`gitleaks`/`knip`、`tsc -b`、CI `rust-ci`/`nextest`/`workflow_call`、`release.yml`、`xtask`
- [ADR 0019 · `core/platform`、`DesktopHost` 与零阻塞锁](0019-platform-layer-desktop-host-and-state-lock.md) — **触发域**：`pamu-platform` 单向 DAG、`DesktopHost`、`StreamSubscriptionRegistry`、`Mutex<State>` 零阻塞 I/O、共享 `GitCli`、`LinesCodec`
- [ADR 0020 · 本地定时任务与零轮询调度](0020-scheduled-tasks.md) — **触发域**：`ScheduledTaskService`、`TaskSchedule`（`jiff`）、`15 s` 唤醒稳定与 `15 min` 宽限、`gate_command`、三模式会话归属、零并发信号量阻塞、工作区级联清理与干净临时 Worktree 回收
- [ADR 0021 · 本地双向 MCP 平台、安全本地管道与双监听器隔离](0021-bidirectional-mcp-platform.md) — **触发域**：`local_ipc`（Windows SID DACL Named Pipe / Unix `0700` UDS `peer_cred`）、`threads` 三列演进与 `ON DELETE SET NULL`、`mcp-scratch/`、公共临时 Worktree 回收、`LocalMcpSettings`/`VaultResetTeardownHook`、双 HTTP 监听器物理隔离、NDJSON 重连桥、入站编排工具与出站 OAuth 2.1 网关
