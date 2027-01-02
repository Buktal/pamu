# 容量上界与超时参数

来源：`packages/contracts/constants.ts` 及对应宿主/存储模块。

## 子系统上界与超时

### 设置、界面与实例

| 常量                                                                               | 值                     |
| ---------------------------------------------------------------------------------- | ---------------------- |
| `CURRENT_SETTINGS_VERSION`                                                         | `1`                    |
| `MAX_PROVIDER_INSTANCES` / `MAX_ENV_VARS_PER_INSTANCE`                             | `64` / `64`            |
| `PROVIDER_CONNECTION_SLOW_LATENCY_MS`                                              | `6,000 ms`             |
| `MAX_CUSTOM_MODELS_PER_INSTANCE` / `MAX_CUSTOM_MODEL_EFFORT_LEVELS`                | `64` / `8`             |
| `MAX_MODEL_PREFERENCES_PER_INSTANCE`                                               | `256`                  |
| `DEFAULT_UI_ZOOM_PERCENT` / `MIN_UI_ZOOM_PERCENT` / `MAX_UI_ZOOM_PERCENT`          | `100` / `50` / `250` % |
| `DEFAULT_UI_FONT_SIZE` / `MIN_UI_FONT_SIZE` / `MAX_UI_FONT_SIZE`                   | `14` / `10` / `36` px  |
| `DEFAULT_CODE_FONT_SIZE` / `MIN_CODE_FONT_SIZE` / `MAX_CODE_FONT_SIZE`             | `13` / `10` / `36` px  |
| `DEFAULT_TERMINAL_FONT_SIZE` / `MIN_TERMINAL_FONT_SIZE` / `MAX_TERMINAL_FONT_SIZE` | `13` / `10` / `36` px  |
| `MAX_FONT_FAMILY_CHARS`                                                            | `128` 字符             |
| `MAX_WINDOW_TITLE_CONTEXT_CHARS`（`commands/shell/window_attention.rs`）           | `120` 字符             |
| `MAX_IPC_ERROR_DETAIL_BYTES`                                                       | `1024` B               |
| `MAX_DISABLED_USER_SKILLS`                                                         | `256`                  |
| `MAX_WORKSPACE_REASONING_EFFORT_ENTRIES`                                           | `256`                  |
| `MAX_WORKSPACE_COMMAND_RULE_SCOPES` / `MAX_COMMAND_RULES_PER_WORKSPACE`            | `128` / `128`          |
| `MAX_COMMAND_RULE_PATTERN_CHARS` / `MAX_WORKSPACE_RULE_KEY_CHARS`                  | `512` / `1024` 字符    |
| `MAX_SHORTCUT_KEY_CHARS`（`host_store/settings_shortcuts.rs`）                     | `16` 字符              |
| `MAX_EXTERNAL_EDITOR_CHARS`                                                        | `512` 字符             |
| `MAX_TERMINAL_SHELL_CHARS` / `MAX_WORKTREE_DIRECTORY_CHARS`                        | `1024` / `1024` 字符   |
| `MAX_CUSTOM_CA_CERT_PATH_CHARS` / `MAX_CUSTOM_CA_CERT_BYTES`                       | `1024` 字符 / `2 MiB`  |
| `MAX_CONNECTION_NOTICES`                                                           | `16`                   |
| `MAX_PERSISTED_COLLAPSED_WORKSPACES`（`ui/state/layoutStore.ts`）                  | `256`                  |
| `DEFAULT_AUTO_ARCHIVE_AFTER_DAYS`                                                  | `30` 天                |
| `AUTO_ARCHIVE_STARTUP_DELAY_MS` / `AUTO_ARCHIVE_SCAN_INTERVAL_MS`                  | `10 s` / `5 min`       |
| `AUTO_ARCHIVE_MAX_BATCH_THREADS`                                                   | `256`                  |
| `SYSTEM_PROXY_REFRESH_TTL`（`core/platform/src/http.rs`，兼主窗口聚焦刷新）        | `5 s`                  |

### 线程、历史分页、检索与草稿

| 常量                                                                                                    | 值                                  |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `MAX_THREAD_TITLE_CHARS` / `AUTO_THREAD_TITLE_MAX_CHARS`                                                | `120` / `80` 字符                   |
| `MAX_THREAD_TAG_CHARS` / `MAX_TAGS_PER_THREAD`                                                          | `32` 字符 / `16` 个                 |
| `HISTORY_PAGE_MAX_TURNS` / `HISTORY_PAGE_MAX_BYTES`                                                     | `200` 轮 / `2 MiB`                  |
| `DEFAULT_ARCHIVED_THREADS_PAGE_SIZE` / `MAX_ARCHIVED_THREADS_PAGE_SIZE`（`model/archive.rs`）           | `50` / `200` 条                     |
| `MAX_ARCHIVED_BATCH_IDS`（`model/archive.rs`）                                                          | `10,000` 条                         |
| `MAX_THREAD_HISTORY_ENTRIES`（`ui/state/navigationStore.ts`）                                           | `50` 条                             |
| `MAX_THREAD_TRACE_TURNS` / `MAX_THREAD_TRACE_WATERFALL_SEGMENTS`                                        | `500` 轮 / `400` 段                 |
| `MAX_CACHED_TRACE_DETAILS`（`useTraceItemDetail.ts`）                                                   | `64` 条                             |
| `MAX_COMMENT_CARDS`（`codeCommentModel.ts`）                                                            | `50` 条                             |
| `SEARCH_MAX_QUERY_CHARS` / `SEARCH_FTS_MIN_CHARS`                                                       | `200` / `3` 字符                    |
| `SEARCH_MAX_RESULTS` / `SEARCH_SNIPPET_MAX_CHARS`                                                       | `50` / `240`                        |
| `MAX_THREAD_DRAFT_BYTES` / `MAX_THREAD_DRAFT_METADATA_BYTES` / `MAX_THREAD_DRAFTS`                      | `256 KiB` / `64 KiB` / `64` 线程    |
| `MAX_QUEUED_FOLLOWUPS_PER_THREAD` / `MAX_STEERS_PER_TURN`                                               | `64` 条 / `16` 条                   |
| `MAX_FOLLOWUP_PROMPT_BYTES` / `MAX_FOLLOWUP_RICH_PROMPT_BYTES`（`followups/commands.rs`，实时引导复用） | `256 KiB` / `512 KiB`               |
| `MAX_FOLLOWUP_REFERENCES`（`followups/commands.rs`，实时引导复用）                                      | `64` 条                             |
| `MAX_EDITING_FOLLOWUP_THREADS`                                                                          | `64` 线程                           |
| `MAX_CONCURRENT_PROJECTION_STREAMS`（`ui/agent/projection/slots.ts`）                                   | `16` 路                             |
| `MAX_RETIRED_PROJECTION_GENERATIONS`（`ui/agent/projection/slots.ts`）                                  | `128` 线程                          |
| `MAX_RECOVERY_BUFFER_FRAMES`（`ui/agent/projection/slots.ts`）                                          | `512` 帧                            |
| `STREAM_RECONNECT_BACKOFF_MS`（`ui/agent/projection/slots.ts`）                                         | `250 / 500 / 1000 / 2000 / 4000 ms` |
| `STREAM_RECONNECT_STABLE_WINDOW_MS`（`ui/agent/projection/slots.ts`）                                   | `10 s`                              |
| `MAX_TRACKED_ANCHOR_SEQUENCES`（`ui/agent/projection/historyActions.ts`）                               | `64` 线程                           |
| `MAX_TRACKED_PERSISTED_WORKSPACES`（`workspaceExecutionPresets.ts`）                                    | `128` 工作区                        |
| `MAX_WORKSPACE_PRESET_MUTEXES`（`workspaceExecutionPresets.ts`）                                        | `64` 工作区                         |
| `MAX_ROLLBACK_SEQUENCE_KEYS`（`workspaceExecutionPresets.ts`）                                          | `512` 键                            |
| `MAX_WORKSPACES`（`storage/workspaces.rs`）                                                             | `200`                               |

### 本地定时任务

| 常量                                                                              | 值                     |
| --------------------------------------------------------------------------------- | ---------------------- |
| `MAX_SCHEDULED_TASKS` / `MAX_RUNS_PER_SCHEDULED_TASK`                             | `100` / `100`          |
| `SCHEDULED_TASK_RUN_RETENTION_DAYS`                                               | `90` 天                |
| `MIN_SCHEDULE_INTERVAL_MS` / `SCHEDULED_TASK_MISFIRE_GRACE_MS`                    | `60 s` / `15 min`      |
| `SCHEDULED_TASK_WAKE_SETTLE_MS`                                                   | `15 s`                 |
| `WAKE_MONITOR_INTERVAL` / `WAKE_JUMP_THRESHOLD_MS`（`lifecycle/wake_monitor.rs`） | `30 s` / `30 s`        |
| `MAX_SCHEDULED_TASK_TITLE_CHARS` / `MAX_SCHEDULED_TASK_PROMPT_BYTES`              | `120` 字符 / `256 KiB` |
| `MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES` / `MAX_SCHEDULED_TASK_REFERENCES`          | `512 KiB` / `64` 条    |
| `MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS`                                           | `2,048` 字符           |
| `SCHEDULED_TASK_GATE_TIMEOUT_MS` / `SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS`     | `60 s` / `120 s`       |
| `SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES`                                            | `8 KiB`                |
| `MAX_RICH_PROMPT_SCAN_DEPTH`                                                      | `32` 层                |
| `MAX_CACHED_TIMEZONE_CATALOGS`（`scheduleTimezones.ts`）                          | `4` 份                 |

### 附件与工作区浏览

| 常量                                                                                                               | 值                           |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `MAX_TURN_ATTACHMENTS` / `MAX_TURN_ATTACHMENTS_TOTAL_BYTES`                                                        | `32` 个 / `50 MiB`           |
| `MAX_IMAGE_ANNOTATIONS` / `MAX_IMAGE_ANNOTATION_HISTORY`                                                           | `200` 条 / `64` 步           |
| `MAX_IMAGE_ANNOTATION_EXPORT_PIXELS` / `MAX_IMAGE_ANNOTATION_TEXT_CHARS`                                           | `32,000,000` px / `200` 字符 |
| `MAX_IMAGE_ANNOTATION_PEN_POINTS`                                                                                  | `2,048` 点                   |
| `OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES` / `MAX_INLINE_EXPAND_TEXT_BYTES`                                            | `32 KiB` / `128 KiB`         |
| `MAX_STAGING_CONCURRENCY_PER_SCOPE`                                                                                | `2`                          |
| `WORKSPACE_DIR_MAX_ENTRIES` / `WORKSPACE_PREVIEW_MAX_BYTES` / `MAX_WATCHED_DIRS`                                   | `2,000` / `8 MiB` / `64`     |
| `WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES`                                                                             | `25 MiB`                     |
| `MAX_DOCUMENT_ATTACHMENT_CACHE_ENTRIES` / `MAX_DOCUMENT_ATTACHMENT_CACHE_BYTES`                                    | `16` 条 / `64 MiB`           |
| `MAX_LINK_RESOLUTION_CACHE` / `LINK_RESOLUTION_TTL_MS`                                                             | `512` 条 / `15 s`            |
| `MAX_OPEN_FILE_TABS` / `MAX_OPEN_DIFF_TABS` / `MAX_RECENT_CLOSED_SIDE_PANE_TABS`（`ui/state/side-pane/recent.ts`） | `16` / `16` / `16`           |
| `MAX_PREVIEW_CARD_CANDIDATES` / `MAX_VISIBLE_PREVIEW_CARDS`（`assistantPreviewCardModel.ts`）                      | `15` / `8`                   |
| `MAX_PREVIEW_VALIDATION_CACHE` / `PREVIEW_VALIDATION_TTL_MS`（`useAssistantPreviewCards.ts`）                      | `128` 条 / `30 s`            |

### 受管 Worktree、检查点与远端交付

| 常量                                                                                                                            | 值                              |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `WORKTREE_CREATE_TIMEOUT_SECS`（创建与重建）/ `MAX_PREVIOUS_WORKTREE_DIRS`                                                      | `120 s` / `16`                  |
| `DEFAULT_RENAME_RETRY_DELAYS_MS`（`pamu-platform`，含 Worktree 删除同卷改名重试）                                               | `50 / 100 / 200 / 400 ms`       |
| `MAX_WORKTREE_INCLUDE_FILES` / `MAX_WORKTREE_INCLUDE_BYTES`                                                                     | `64` / `16 MiB`                 |
| `MAX_WORKTREE_SETUP_COMMAND_CHARS`                                                                                              | `8,192` 字符                    |
| `WORKTREE_PROBE_CONCURRENCY`（`worktrees/reconcile.rs`）                                                                        | `4`                             |
| `CHECKPOINT_BASELINE_TIMEOUT_MS` / `CHECKPOINT_GIT_OP_TIMEOUT_MS`                                                               | `5 s` / `30 s`                  |
| 检查点超时退避阶梯（`CHECKPOINT_TIMEOUT_BACKOFF_SCHEDULE_MS`）                                                                  | `60 s / 120 s / 300 s`          |
| `MAX_CHECKPOINTS_PER_THREAD` / `MAX_CHECKPOINT_FILES_SUMMARY`                                                                   | `64` / `500`                    |
| `CHECKPOINT_DIFF_MAX_BYTES` / `CHECKPOINT_DIFF_TRUNCATED_MARKER`                                                                | `8 MiB` / `"\n\n[truncated]"`   |
| `MAX_PREPARED_COMMIT_MSG_BYTES`（`git/status.rs`）                                                                              | `16 KiB`                        |
| `UNTRACKED_LINE_COUNT_MAX_BYTES` / `UNTRACKED_LINE_COUNT_MAX_FILES` / `UNTRACKED_LINE_COUNT_MAX_TOTAL_BYTES`（`git/status.rs`） | `1 MiB` / `512` 个 / `8 MiB`    |
| `MAX_TRACKED_BUILD_DIRS`（`git/watcher.rs`）                                                                                    | `512` 条                        |
| `DEFAULT_GIT_LOG_LIMIT` / `MAX_GIT_LOG_LIMIT`（`git/history.rs`）                                                               | `50` / `200` 条                 |
| `GIT_REMOTE_SYNC_TIMEOUT_MS`                                                                                                    | `120 s`                         |
| `GIT_PUSH_TIMEOUT_MS` / `GIT_PUSH_MAX_OUTPUT_BYTES` / `GIT_PUSH_PREVIEW_MAX_COMMITS`                                            | `300 s` / `2 MiB` / `50`        |
| `SSH_CONFIG_RESOLVE_TIMEOUT_MS` / `SSH_HOST_ALIAS_CACHE_MAX_ENTRIES`（`git_delivery/ssh_alias.rs`）                             | `1 s` / `64` 条                 |
| `GH_CLI_TIMEOUT_MS` / `GH_CLI_MAX_CONCURRENCY`                                                                                  | `30 s` / `4`                    |
| `GLAB_CLI_TIMEOUT_MS` / `GLAB_CLI_MAX_CONCURRENCY`                                                                              | `30 s` / `4`                    |
| `GITLAB_MAX_CHILD_PIPELINES` / `GITLAB_PIPELINE_FETCH_CONCURRENCY`                                                              | `20` / `4`                      |
| `PR_REVIEW_THREADS_MAX_ITEMS` / `PR_REVIEW_COMMENTS_PER_THREAD_MAX`                                                             | `50` / `20`                     |
| `PR_CHECK_LOG_MAX_BYTES` / `PR_CHECK_LOG_MAX_LINES`                                                                             | `16 KiB` / `200` 行             |
| `PR_CACHE_MAX_ENTRIES` / `PR_CACHE_TTL_MS` / `PR_CLI_UNAVAILABLE_TTL_MS`（`pull_requests/cache.rs`）                            | `128` / `60 s` / `10 s`         |
| `MAX_PR_REFERENCE_CHARS`（`pull_requests/reference.rs`）                                                                        | `2,048` 字符                    |
| `TEXT_GENERATION_TIMEOUT_MS` / `MAX_CONCURRENT_TEXT_GENERATIONS`                                                                | `120 s` / `4`                   |
| `TEXT_GENERATION_MAX_PROMPT_BYTES` / `TEXT_GENERATION_MAX_OUTPUT_BYTES`                                                         | `64 KiB` / `32 KiB`             |
| `GIT_AI_STAT_MAX_BYTES` / `GIT_AI_DIFF_MAX_BYTES` / `GIT_AI_COMMIT_LOG_MAX_BYTES`                                               | `6 KiB` / `36 KiB` / `12 KiB`   |
| `GIT_AI_PR_TEMPLATE_MAX_BYTES` / `GIT_AI_RECENT_SUBJECTS_LIMIT`                                                                 | `8 KiB` / `10` 条               |
| `MAX_GENERATED_COMMIT_MESSAGE_BYTES` / `MAX_GENERATED_PR_TITLE_CHARS` / `MAX_GENERATED_PR_BODY_BYTES`                           | `4 KiB` / `200` 字符 / `16 KiB` |
| `GIT_CONFLICT_PROMPT_MAX_CHARS` / `MAX_CONFLICT_FILES_IN_PROMPT`（`gitConflictAgentActions.ts`）                                | `16,000` 字符 / `50` 个         |

### 集成终端（PTY）

| 常量                                                                              | 值                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `MAX_ACTIVE_TERMINALS_GLOBAL`                                                     | `64`（计活跃及在途关闭 PTY；不设单执行根目录上限）     |
| `MAX_TERMINAL_HOST_ENTRIES`（`terminalHostRegistry.ts`）                          | `64`（前端模块级 DOM 宿主注册表上限，按 LRU 淘汰暂存） |
| `TERMINAL_SCROLLBACK_MAX_LINES` / `TERMINAL_SCROLLBACK_MAX_BYTES`                 | `10,000` 行 / `4 MiB`                                  |
| `TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES` / `TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES` | `128 KiB` / `256 KiB`                                  |
| `TERMINAL_MAX_WRITE_BYTES`                                                        | `64 KiB`                                               |
| `CONPTY_INITIAL_DSR_TIMEOUT`（`core/runtime/src/terminal/live_pty.rs`）           | `1 s`（Windows ConPTY 初始 DSR 过滤器自动解除窗口）    |
| `TERMINAL_DEFAULT_COLS` × `TERMINAL_DEFAULT_ROWS`                                 | `80 × 24`                                              |
| `TERMINAL_MIN_COLS` × `TERMINAL_MIN_ROWS`                                         | `2 × 1`                                                |
| `TERMINAL_MAX_COLS` × `TERMINAL_MAX_ROWS`                                         | `1,000 × 500`                                          |

### 会话进阶操作与子 Agent

| 常量                                                                                                                | 值                                     |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `MAX_SUBAGENT_TRACE_ITEMS` / `MAX_SUBAGENT_TRACE_ITEM_BYTES`                                                        | `128` / `64 KiB`                       |
| `MAX_SUBAGENT_TRACE_TOTAL_BYTES` / `MAX_OPEN_SUBAGENT_TABS` / `MAX_CAPSULE_SUBAGENT_ENTRIES`                        | `256 KiB` / `8` / `32`                 |
| `MAX_HYDRATED_SUBAGENT_MESSAGES`（`packages/claude-bridge/src/subagents/bounds.ts`）                                | `100` 条                               |
| `MAX_PENDING_INTERACTION_REQUESTS`（`packages/claude-bridge/src/state.ts`）                                         | `64` 条                                |
| `MAX_TRACKED_MODELS_PER_QUERY`（`packages/claude-bridge/src/state.ts`）                                             | `32` 模型                              |
| `MAX_OPEN_SIDE_CHAT_TABS` / `MAX_SELECTION_QUOTES_PER_TURN`                                                         | `8` / `8`                              |
| `MAX_OPEN_BROWSER_TABS` / `MAX_BROWSER_LOCAL_ASSET_BYTES`                                                           | `4` / `32 MiB`                         |
| `MAX_BROWSER_URL_CHARS`                                                                                             | `4,096` 字符                           |
| `MAX_WEB_ELEMENT_TEXT_CHARS` / `MAX_WEB_ELEMENT_HTML_CHARS`                                                         | `2,000` / `4,000` 字符                 |
| 本地 HTML 预览服务（`local_server.rs`）：Token LRU / 并发连接 / 请求头 / 读超时 / 写超时                            | `32` / `32` / `8 KiB` / `5 s` / `15 s` |
| 元素拾取轮询（`browser_preview/mod.rs`）：间隔 / 最大次数（总超时）                                                 | `75 ms` / `4,000`（`5 min`）           |
| `PERCEPTION_EVAL_TIMEOUT`（`browser_preview/perception.rs`）                                                        | `2 s`                                  |
| `MCP_BROWSER_DOM_DEFAULT_MAX_CHARS` / `MCP_BROWSER_DOM_HARD_MAX_CHARS`（`mcp/host_toolkit.rs`）                     | `2,000` / `4,000` 字符                 |
| `MCP_BROWSER_CONSOLE_DEFAULT_LIMIT` / `MCP_BROWSER_CONSOLE_HARD_LIMIT`（`mcp/host_toolkit.rs`）                     | `20` / `50` 条                         |
| `MAX_SELECTION_QUOTE_CHARS` / `MAX_SELECTION_QUOTES_TOTAL_CHARS`                                                    | `8,000` / `16,000` 字符                |
| `MAX_PPTX_ELEMENT_COMMENT_CHARS`                                                                                    | `1,000` 字符                           |
| `MAX_THREAD_SESSION_CURSORS`                                                                                        | `16` 条                                |
| `CONTEXT_HANDOFF_MAX_TOKENS` / `CONTEXT_HANDOFF_MAX_BYTES`                                                          | `16,000` / `64 KiB`                    |
| `CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW` / `CONTEXT_HANDOFF_MIN_RESERVE_TOKENS` / `CONTEXT_HANDOFF_RESERVE_PERCENT` | `128,000` / `16,000` / `25%`           |
| `CONTEXT_HANDOFF_MAX_MESSAGE_BYTES` / `CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES`                                      | `6 KiB` / `512 B`                      |
| `NATIVE_SESSION_SCAN_PAGE_SIZE` / `NATIVE_SESSION_SCAN_MAX_TOTAL`                                                   | `100` / `500`                          |
| `NATIVE_SESSION_META_MAX_LINES` / `NATIVE_SESSION_META_MAX_BYTES`                                                   | `16` / `64 KiB`                        |
| `NATIVE_SESSION_FILE_TIMEOUT_MS` / `NATIVE_SESSION_SCAN_TIMEOUT_MS`                                                 | `5 s` / `30 s`                         |
| `NATIVE_SESSION_IMPORT_MAX_TURNS` / `NATIVE_SESSION_IMPORT_MAX_BYTES`                                               | `200` / `4 MiB`                        |
| `CONTEXT_COMPACTION_TIMEOUT_MS` / `CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS`                                        | `180 s` / `15 s`                       |
| `MAX_QUEUED_COMPACTIONS_PER_THREAD` / `THREAD_FORK_NATIVE_TIMEOUT_MS`                                               | `1` / `30 s`                           |

### 扩展、外部 MCP、市场与用量定价

| 常量                                                                                                                                             | 值                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `MAX_USER_EXTERNAL_MCP_SERVERS` / `MAX_WORKSPACE_EXTERNAL_MCP_SERVERS`                                                                           | `64` / `64`                                                            |
| `LOCAL_MCP_MIN_HTTP_PORT` / `LOCAL_MCP_MAX_HTTP_PORT` / `MAX_LOCAL_MCP_HTTP_SESSIONS`                                                            | `1024` / `65535` / `64`                                                |
| 本地 MCP 传输与守卫（`mcp_host/`）：重连预算 / 退避 / 外部与内部会话空闲 / 并发 / 请求体 / 客户端配置上限                                        | `15 s` / `50 ms→500 ms` / `30 min` & `24 h` / `64` / `4 MiB` / `4 MiB` |
| `MAX_LOCAL_IPC_CONNECTIONS` / `MAX_BRIDGE_LINE_BYTES` / `MAX_INFLIGHT_PROXY_REQUESTS`                                                            | `64` / `8 MiB` / `32`                                                  |
| `BRIDGE_UPSTREAM_HEADER_TIMEOUT` / `BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT` / `MAX_TOOLS_LIST_NORMALIZE_BYTES`                                      | `30 s` / `180 s` / `8 MiB`                                             |
| `MAX_INTERNAL_MCP_TOKENS` / `INTERNAL_TOKEN_IDLE_TTL` / `MAX_GATEWAY_TOKENS` / `MAX_GATEWAY_SSE_STREAMS`                                         | `512` / `24 h` / `512` / `64`                                          |
| `OAUTH_INTERACTIVE_LOGIN_TIMEOUT` / `DEFAULT_OAUTH_REQUEST_TIMEOUT` / `MAX_OAUTH_RESPONSE_BYTES` / `MAX_OAUTH_REDIRECTS`                         | `5 min` / `30 s` / `1 MiB` / `5` 跳                                    |
| `OAUTH_PROACTIVE_REFRESH_BUFFER_SECS`（主动刷新公式 `min(30, expires_in / 2).max(1)`）                                                           | `30 s`                                                                 |
| `MCP_WAIT_MAX_MS` / `MCP_PROGRESS_INTERVAL_MS` / `MCP_WAIT_MAX_TASKS` / `MCP_POST_TURN_CLEANUP_WAIT`（`mcp/config.rs`）                          | `150 s` / `15 s` / `32` / `5 s`                                        |
| `MCP_INSPECT_MAX_BYTES` / `MCP_IDEMPOTENCY_LRU_CAPACITY` / `HEAVY_HISTORY_READ_MAX_CONCURRENCY`                                                  | `8 KiB` / `256` / `2`                                                  |
| `MAX_MCP_CALLER_LABEL_CHARS`                                                                                                                     | `128` 字符                                                             |
| `MAX_EXTERNAL_MCP_ENV_VARS` / `MAX_EXTERNAL_MCP_HEADERS` / `MAX_EXTERNAL_MCP_ARGS`                                                               | `64` / `64` / `128`                                                    |
| `MAX_MCP_JSON_PASTE_BYTES` / `MAX_MCP_JSON_PASTE_SERVERS`（`extensions/mcp/paste/`）                                                             | `256 KiB` / `64`                                                       |
| `MAX_WORKSPACE_PROJECT_RULES` / `MAX_PROJECT_RULE_PREVIEW_BYTES`                                                                                 | `32` / `100 KiB`                                                       |
| `MAX_WORKSPACE_SKILLS` / `MAX_TURN_SKILLS` / `MAX_SKILL_DESCRIPTION_CHARS`                                                                       | `128` / `16` / `250` 字符                                              |
| `MAX_SKILL_ARCHIVE_BYTES` / `MAX_SKILL_UNPACKED_BYTES` / `MAX_SKILL_FILES` / `MAX_SKILL_DIRECTORY_DEPTH`                                         | `32 MiB` / `64 MiB` / `500` 个 / `8` 层                                |
| `MAX_ZIP_CENTRAL_DIR_ENTRIES`（`extensions/skills/import.rs`）                                                                                   | `10,000` 条                                                            |
| `SKILLS_REGISTRY_SEARCH_TIMEOUT_MS` / `SKILLS_REGISTRY_MAX_RESPONSE_BYTES` / `SKILLS_REGISTRY_MAX_RESULTS`                                       | `15 s` / `2 MiB` / `50` 条                                             |
| `SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS` / `SKILLS_REMOTE_MAX_REDIRECTS`                                                                               | `60 s` / `3` 跳                                                        |
| `MAX_MANAGED_SKILL_RECORDS`（`extensions/skills/manifest.rs`）                                                                                   | `512` 条                                                               |
| `EXTERNAL_MCP_STDERR_MAX_BYTES` / `EXTERNAL_MCP_PROBE_MAX_CONCURRENCY`                                                                           | `4 KiB` / `4`                                                          |
| `EXTERNAL_MCP_PROBE_TIMEOUT_MS` / `EXTERNAL_MCP_PING_TIMEOUT_MS`                                                                                 | `20 s` / `5 s`                                                         |
| `MCP_DISCOVERY_TIMEOUT_MS` / `MCP_TOTAL_DISCOVERY_TIMEOUT_MS`（`adapters/pi/src/mcp_framing.js`）                                                | `6 s` / `8 s`                                                          |
| `CONTROL_CALL_TIMEOUT_MS` / `IDLE_CLOSE_TIMEOUT_MS`（`claude-bridge/src/session/query.ts`）                                                      | `5 s` / `3 s`                                                          |
| `ACP_CONFIG_SWITCH_MIN_TIMEOUT` / `ACP_CONFIG_SWITCH_MAX_TIMEOUT`（`adapters/acp/src/session_config.rs`，按握手超时半值缩放）                    | `10 s` / `30 s`                                                        |
| `EXTENSIONS_DISCOVERY_CACHE_TTL_MS`                                                                                                              | `20 s`                                                                 |
| `MAX_CLAUDE_RULES_DEPTH` / `MAX_ELICITATION_QUESTIONS`                                                                                           | `4` 层 / `32` 项                                                       |
| `MAX_BYPASS_CACHE_ENTRIES` / `BYPASS_CACHE_TTL_MS`（`claude-bridge/src/policy.ts`）                                                              | `32` 条 / `15 s`                                                       |
| `MAX_NODE_VERSION_CACHE_ENTRIES`（`adapters/claude/src/runner.rs`）                                                                              | `16` 条                                                                |
| `MAX_API_DISCOVERED_MODELS` / `MAX_API_MODEL_PAGES`（`adapters/support/src/auth/endpoint/payload.rs`）                                           | `2,000` / `10` 页                                                      |
| `OLLAMA_SHOW_MAX_CONCURRENCY` / `OLLAMA_SHOW_MAX_MODELS`（`adapters/support/src/auth/endpoint/ollama.rs`）                                       | `4` / `64`                                                             |
| `CLAUDE_CATALOG_PROBE_TIMEOUT` / `STANDALONE_CATALOG_TIMEOUT_MS` / `ACP_CATALOG_PROBE_TIMEOUT`                                                   | `25 s` / `20 s` / `30 s`                                               |
| `CLAUDE_USAGE_PROBE_TIMEOUT` / `STANDALONE_USAGE_TIMEOUT_MS`（Claude 按需配额探活）                                                              | `12 s` / `10 s`                                                        |
| `IDLE_LOCAL_SERVER_TTL` / `MAX_IDLE_LOCAL_SERVERS`（OpenCode 本地常驻池）                                                                        | `30 s` / `4` 个                                                        |
| `MAX_PROBE_TIMEOUT_SECS`（全部探测 / 握手超时环境变量夹紧上限）                                                                                  | `180 s`                                                                |
| 探测与握手默认超时：Legacy SSE / 版本 / Claude 登录 / Codex app-server、login 与目录                                                             | `15 s` / `15 s` / `20 s` / `20 s`、`15 s` 与 `12 s`                    |
| 探测与握手默认超时：OpenCode 远程 / ACP 握手 / Antigravity（握手、版本、配额、目录）                                                             | `8 s` / `30 s` / `90 s`、`90 s`、`60 s`、`90 s`                        |
| `ACP_REGISTRY_MAX_BYTES` / `ACP_REGISTRY_MAX_AGENTS` / `ACP_REGISTRY_FETCH_TIMEOUT_MS`                                                           | `1 MiB` / `512` / `15 s`                                               |
| `MARKETPLACE_CACHE_TTL_MS` / `MARKETPLACE_BROKEN_PROBE_CACHE_TTL_MS`（`providers/marketplace/version.rs`） / `MARKETPLACE_PROBE_MAX_CONCURRENCY` | `10 min` / `10 s` / `6`                                                |
| `MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS` / `MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS`                                                                   | `15 s` / `10 s`                                                        |
| `USAGE_RAW_RETENTION_DAYS` / `USAGE_RAW_MAX_ROWS` / `USAGE_THREAD_RANKING_LIMIT`                                                                 | `90` 天 / `200,000` 行 / `100`                                         |
| `PRICING_CATALOG_MAX_BYTES` / `PRICING_CATALOG_TTL_SECS`                                                                                         | `16 MiB` / `24 h`                                                      |
| `PRICING_SYNC_COOLDOWN_SECS` / `PRICING_FETCH_TIMEOUT_SECS`                                                                                      | `60 s` / `60 s`                                                        |
| `DEFAULT_COST_MULTIPLIER_BPS` / `MIN_COST_MULTIPLIER_BPS` / `MAX_COST_MULTIPLIER_BPS`                                                            | `10,000` / `100` / `1,000,000` bps（`1.0x` / `0.01x`–`100.0x`）        |
| `MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION`                                                                                                  | `1,000,000,000,000,000`（`$1,000,000` / 1M tokens）                    |

### 诊断包、自动更新、日志与启停预算

| 常量 / 项                                                                                                      | 值                                                                |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `DIAGNOSTIC_BUNDLE_MAX_BYTES`                                                                                  | `10 MiB`                                                          |
| `AUTO_UPDATE_STARTUP_DELAY_MS` / `AUTO_UPDATE_CHECK_INTERVAL_MS`                                               | `15 s` / `6 h`                                                    |
| `MAX_UPDATE_PAYLOAD_BYTES` / `UPDATE_CHECK_TIMEOUT` / `UPDATE_DOWNLOAD_TIMEOUT`                                | `512 MiB` / `60 s` / `600 s`                                      |
| 普通日志（`local_logs.rs`）：单文件 / 归档份数 / 保留期 / 总量                                                 | `5 MiB` / `9` / `7` 天 / `50 MiB`                                 |
| 崩溃日志（`crash.rs`）：单文件 / 份数 / 堆栈上限                                                               | `5 MiB` / `2` / `64 KiB`                                          |
| 启动与退出（`startup/` / `exit/`）：首屏 / 显式退出 / 会话结束 / 草稿刷新 / 弹窗 ACK                           | `20 s` / `15 s` / `4 s` / `500 ms` / `800 ms`（隐藏唤醒 `2.5 s`） |
| 停机排空在途数据动作（`exit/`）：显式退出 / Windows 会话结束                                                   | `4 s` / `2 s`（常规外部退出直接拦截）                             |
| 登录 Shell 环境采集（`login_shell_env.rs`）：`LOGIN_SHELL_ENV_TIMEOUT_MS` / `MAX_LOGIN_SHELL_ENV_OUTPUT_BYTES` | `3 s` / `256 KiB`                                                 |
| `HEADLESS_IDLE_EXIT_TIMEOUT`（`lifecycle/idle_exit.rs`）                                                       | `15 min`                                                          |
| `MAX_DEEP_LINK_PROMPT_BYTES` / `MAX_PENDING_DEEP_LINKS`                                                        | `8 KiB` / `16` 条                                                 |
| `DEEP_LINK_PREVIEW_MAX_CHARS` / `DEEP_LINK_PREVIEW_MAX_LINES`                                                  | `240` 字符 / `4` 行                                               |
| `MAX_DEEP_LINK_RAW_URL_BYTES`（`host_contracts/deep_link.rs`）                                                 | `32 KiB`                                                          |
| 快照保留与恢复上限（`snapshot.rs` / `recovery.rs`）：`MAX_BACKUP_COUNT` / `MAX_BACKUP_TOTAL_BYTES`             | `5` 份 / `2 GiB`（预检优先采用逻辑页字节数）                      |

## 默认远端端点

| 用途              | 常量                          | 默认 URL                                                               |
| ----------------- | ----------------------------- | ---------------------------------------------------------------------- |
| ACP Registry 清单 | `ACP_REGISTRY_URL`            | `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` |
| ACP 图标前缀      | `ACP_REGISTRY_ICON_PREFIX`    | `https://cdn.agentclientprotocol.com/`                                 |
| 模型定价目录      | `DEFAULT_PRICING_CATALOG_URL` | `https://models.dev/api.json`                                          |
| 公开技能目录      | `DEFAULT_SKILLS_REGISTRY_URL` | `https://skills.sh/api/search`                                         |
| 发布下载页        | `DEFAULT_RELEASES_PAGE_URL`   | `https://github.com/Buktal/pamu/releases/latest`                       |
