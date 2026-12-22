# 容量上界、超时与能力基线

来源：`packages/contracts/constants.ts` 及对应宿主模块。

## 核心上界与超时

| 域                    | 常量 / 项                                                                                                                                                                        | 值                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **实例与设置**        | `CURRENT_SETTINGS_VERSION` / `MAX_PROVIDER_INSTANCES`                                                                                                                            | `1` / `64`                                         |
|                       | `DEFAULT_UI_ZOOM_PERCENT` / `MIN_UI_ZOOM_PERCENT` / `MAX_UI_ZOOM_PERCENT`                                                                                                        | `100` / `80` / `150` %                             |
|                       | `DEFAULT_UI_FONT_SIZE` / `MIN_UI_FONT_SIZE` / `MAX_UI_FONT_SIZE`                                                                                                                 | `14` / `12` / `20` px                              |
|                       | `DEFAULT_CODE_FONT_SIZE` / `MIN_CODE_FONT_SIZE` / `MAX_CODE_FONT_SIZE`                                                                                                           | `13` / `12` / `20` px                              |
|                       | `MAX_DISABLED_USER_SKILLS` / `MAX_EXTERNAL_EDITOR_CHARS`                                                                                                                         | `256` / `512` 字符                                 |
|                       | `MAX_TERMINAL_SHELL_CHARS` / `MAX_WORKTREE_DIRECTORY_CHARS`                                                                                                                      | `1024` / `1024` 字符                               |
|                       | `MAX_CONNECTION_NOTICES`                                                                                                                                                         | `16`                                               |
| **线程、历史与检索**  | `MAX_THREAD_TITLE_CHARS` / `AUTO_THREAD_TITLE_MAX_CHARS`                                                                                                                         | `120` / `80` 字符                                  |
|                       | `HISTORY_PAGE_MAX_TURNS` / `HISTORY_PAGE_MAX_BYTES`                                                                                                                              | `200` 轮 / `2 MiB`                                 |
|                       | `SEARCH_MAX_QUERY_CHARS` / `SEARCH_FTS_MIN_CHARS` / `SEARCH_MAX_RESULTS` / `SEARCH_SNIPPET_MAX_CHARS`                                                                            | `200` / `3` / `50` / `240`                         |
|                       | `COMPOSER_DRAFT_MAX_BYTES` / `MAX_COMPOSER_DRAFTS`                                                                                                                               | `256 KiB` / `64` 线程                              |
|                       | `MAX_SUBAGENT_TRACE_ITEMS` / `MAX_SUBAGENT_TRACE_ITEM_BYTES` / `MAX_SUBAGENT_TRACE_TOTAL_BYTES` / `MAX_OPEN_SUBAGENT_TABS`                                                       | `128` / `4 KiB` / `64 KiB` / `8`                   |
| **附件**              | `MAX_TURN_ATTACHMENTS` / `MAX_TURN_ATTACHMENTS_TOTAL_BYTES`                                                                                                                      | `8` 个 / `50 MiB`                                  |
|                       | `OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES` / `MAX_STAGING_CONCURRENCY_PER_SCOPE`                                                                                                     | `15 KiB` / `2`                                     |
| **工作区与 Worktree** | `WORKSPACE_DIR_MAX_ENTRIES` / `WORKSPACE_PREVIEW_MAX_BYTES` / `MAX_WATCHED_DIRS`                                                                                                 | `2,000` / `8 MiB` / `64`                           |
|                       | `WORKTREE_CREATE_TIMEOUT_SECS` / `MAX_PREVIOUS_WORKTREE_DIRS`                                                                                                                    | `120 s` / `16`                                     |
| **检查点**            | `CHECKPOINT_BASELINE_TIMEOUT_MS` / `CHECKPOINT_GIT_OP_TIMEOUT_MS`                                                                                                                | `5 s` / `30 s`                                     |
|                       | `MAX_CHECKPOINTS_PER_THREAD` / `MAX_CHECKPOINT_FILES_SUMMARY` / `CHECKPOINT_DIFF_MAX_BYTES` / `CHECKPOINT_DIFF_TRUNCATED_MARKER`                                                 | `64` / `500` / `8 MiB` / `"\n\n[truncated]"`       |
| **Git 推送与 PR**     | `GIT_PUSH_TIMEOUT_MS` / `GIT_PUSH_MAX_OUTPUT_BYTES` / `GIT_PUSH_PREVIEW_MAX_COMMITS`                                                                                             | `300 s` / `2 MiB` / `50`                           |
|                       | `GH_CLI_TIMEOUT_MS` / `GH_CLI_MAX_CONCURRENCY`                                                                                                                                   | `30 s` / `4`                                       |
|                       | `PR_CACHE_MAX_ENTRIES` / `PR_CACHE_TTL_MS`                                                                                                                                       | `128` / `60 s`                                     |
| **终端 PTY**          | `MAX_TERMINALS_PER_EXECUTION_ROOT` / `MAX_ACTIVE_TERMINALS_GLOBAL`                                                                                                               | `4` / `8`（仅计活跃）                              |
|                       | `TERMINAL_SCROLLBACK_MAX_LINES` / `TERMINAL_SCROLLBACK_MAX_BYTES`                                                                                                                | `10,000` 行 / `4 MiB`                              |
|                       | `TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES` / `TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES` / `TERMINAL_MAX_WRITE_BYTES`                                                                   | `128 KiB` / `256 KiB` / `64 KiB`                   |
|                       | `TERMINAL_DEFAULT_COLS` × `TERMINAL_DEFAULT_ROWS` / `TERMINAL_MIN_COLS` × `TERMINAL_MIN_ROWS`                                                                                    | `80 × 24` / `2 × 1`                                |
| **会话操作**          | `CONTEXT_HANDOFF_MAX_TOKENS` / `CONTEXT_HANDOFF_MAX_BYTES` / `CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW` / `CONTEXT_HANDOFF_MIN_RESERVE_TOKENS` / `CONTEXT_HANDOFF_RESERVE_PERCENT` | `16,000` / `64 KiB` / `128,000` / `16,000` / `25%` |
|                       | `CONTEXT_HANDOFF_MAX_MESSAGE_BYTES` / `CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES`                                                                                                   | `6 KiB` / `512 B`                                  |
|                       | `NATIVE_SESSION_SCAN_PAGE_SIZE` / `NATIVE_SESSION_SCAN_MAX_TOTAL` / `NATIVE_SESSION_META_MAX_LINES` / `NATIVE_SESSION_META_MAX_BYTES`                                            | `100` / `500` / `16` / `64 KiB`                    |
|                       | `NATIVE_SESSION_FILE_TIMEOUT_MS` / `NATIVE_SESSION_SCAN_TIMEOUT_MS` / `NATIVE_SESSION_IMPORT_MAX_TURNS` / `NATIVE_SESSION_IMPORT_MAX_BYTES`                                      | `5 s` / `30 s` / `200` / `4 MiB`                   |
|                       | `CONTEXT_COMPACTION_TIMEOUT_MS` / `CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS` / `MAX_QUEUED_COMPACTIONS_PER_THREAD`                                                               | `180 s` / `15 s` / `1`                             |
|                       | `THREAD_FORK_NATIVE_TIMEOUT_MS`                                                                                                                                                  | `30 s`                                             |
| **扩展与外部 MCP**    | `MAX_USER_EXTERNAL_MCP_SERVERS` / `MAX_WORKSPACE_EXTERNAL_MCP_SERVERS`                                                                                                           | `64` / `64`                                        |
|                       | `MAX_WORKSPACE_EXTENSION_TRUST_RECORDS`                                                                                                                                          | `256`                                              |
|                       | `MAX_WORKSPACE_PROJECT_RULES` / `MAX_PROJECT_RULE_PREVIEW_BYTES`                                                                                                                 | `32` / `100 KiB`                                   |
|                       | `MAX_WORKSPACE_SKILLS` / `MAX_SKILL_DESCRIPTION_CHARS`                                                                                                                           | `128` / `250` 字符                                 |
|                       | `EXTERNAL_MCP_STDERR_MAX_BYTES` / `EXTERNAL_MCP_PROBE_TIMEOUT_MS` / `EXTERNAL_MCP_PING_TIMEOUT_MS` / `EXTERNAL_MCP_PROBE_MAX_CONCURRENCY`                                        | `4 KiB` / `30 s` / `5 s` / `4`                     |
| **市场与用量**        | `ACP_REGISTRY_MAX_BYTES` / `ACP_REGISTRY_MAX_AGENTS` / `ACP_REGISTRY_FETCH_TIMEOUT_MS` / `MARKETPLACE_CACHE_TTL_MS`                                                              | `1 MiB` / `512` / `15 s` / `10 min`                |
|                       | `MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS` / `MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS` / `MARKETPLACE_PROBE_MAX_CONCURRENCY`                                                             | `5 s` / `10 s` / `6`                               |
|                       | `USAGE_RAW_RETENTION_DAYS` / `USAGE_RAW_MAX_ROWS` / `USAGE_THREAD_RANKING_LIMIT`                                                                                                 | `90` 天 / `200,000` 行 / `100`                     |
|                       | `PRICING_CATALOG_MAX_BYTES` / `PRICING_CATALOG_TTL_SECS` / `PRICING_SYNC_COOLDOWN_SECS` / `PRICING_FETCH_TIMEOUT_SECS`                                                           | `16 MiB` / `24 h` / `60 s` / `15 s`                |
| **诊断、更新与日志**  | `DIAGNOSTIC_BUNDLE_MAX_BYTES`                                                                                                                                                    | `10 MiB`                                           |
|                       | `AUTO_UPDATE_STARTUP_DELAY_MS` / `AUTO_UPDATE_CHECK_INTERVAL_MS` / `MAX_UPDATE_PAYLOAD_BYTES`                                                                                    | `15 s` / `6 h` / `512 MiB`                         |
|                       | `UPDATE_CHECK_TIMEOUT` / `UPDATE_DOWNLOAD_TIMEOUT`                                                                                                                               | `60 s` / `600 s`                                   |
|                       | `MAX_WORKSPACES`（`storage/workspaces.rs`）                                                                                                                                      | `200`                                              |
|                       | 普通日志（`local_logs.rs`）：单文件 / 归档份数 / 保留期 / 总量                                                                                                                   | `5 MiB` / `9` / `7` 天 / `50 MiB`                  |
|                       | 崩溃日志（`crash.rs`）：单文件 / 份数 / 堆栈上限                                                                                                                                 | `5 MiB` / `2` / `64 KiB`                           |
|                       | 启动与退出（`startup.rs` / `exit.rs`）：首屏 / 显式退出 / 会话结束                                                                                                               | `20 s` / `15 s` / `4 s`                            |

## 默认远端端点

| 用途         | 常量 / URL                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------ |
| ACP Registry | `ACP_REGISTRY_URL`：`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` |
| ACP 图标前缀 | `ACP_REGISTRY_ICON_PREFIX`：`https://cdn.agentclientprotocol.com/`                         |
| 模型定价目录 | `DEFAULT_PRICING_CATALOG_URL`：`https://models.dev/api.json`                               |
| 发布下载页   | `DEFAULT_RELEASES_PAGE_URL`：`https://github.com/Buktal/pamu/releases/latest`              |

## Provider 默认强调色与静态能力基线

`antigravity` 与 `acp` 会在握手后动态更新能力（`dynamicCapabilities: true`）。

| Provider      | 强调色    | 流式/工具/中断/审批/问答 | `resume` | 图片 / PDF | 单附件 / 总量上限   | 目录 / 斜杠命令 / 热切模型 / 热切权限 | 压缩 / 分叉 / 列表 / 子 Agent / 子取消 / 上下文 |
| ------------- | --------- | ------------------------ | -------- | ---------- | ------------------- | ------------------------------------- | ----------------------------------------------- |
| `claude`      | `orange`  | 全支持                   | 是       | 是 / 是    | `28 MiB` / `28 MiB` | 是 / 是 / 是 / 是                     | 是（含自定义指令）/ 是 / 是 / 是 / 是 / 是      |
| `codex`       | `emerald` | 全支持                   | 是       | 是 / 否    | `20 MiB` / `50 MiB` | 是 / 否 / 是 / 是                     | 是 / 是 / 是 / 是 / 是 / 是                     |
| `antigravity` | `blue`    | 全支持                   | 是       | 是 / 否    | `20 MiB` / `50 MiB` | 是 / 是 / 是 / 是                     | 否 / 否 / 否 / 否 / 否 / 否                     |
| `opencode`    | `violet`  | 全支持                   | 是       | 是 / 否    | `10 MiB` / `20 MiB` | 是 / 是 / 是 / 是                     | 是 / 是 / 是 / 是 / 是 / 是                     |
| `pi`          | `amber`   | 全支持                   | 是       | 是 / 否    | `10 MiB` / `20 MiB` | 是 / 是 / 是 / 否                     | 是（含自定义指令）/ 是 / 是 / 是 / 否 / 是      |
| `acp`         | `slate`   | 缺 `toolProgress`        | 否       | 否 / 否    | `null` / `null`     | 否 / 否 / 否 / 否                     | 否 / 否 / 否 / 否 / 否 / 否                     |
