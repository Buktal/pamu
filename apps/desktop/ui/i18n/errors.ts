/**
 * Bilingual copy for cross-cutting command failures and structured IPC error codes.
 * Shared across UI features and assembled by `i18n/index.ts`.
 */
import type { CommandFailureCode } from "@pamu/contracts";
import { defineLocaleBundle } from "./bundle";

const zhErrorCodes = {
  disk_full: "物理磁盘可用空间不足，请释放磁盘空间后重试。",
  corrupt_database:
    "线程数据库已损坏或无法读取，请重启 Pamu 并查看原生故障提示。",
  data_action_in_progress: "正在退出或执行导出、恢复、重置，请稍后重试。",
  unsafe_snapshot_target: "请选择 Pamu 用户数据目录之外的位置保存快照。",
  snapshot_retention_exceeded:
    "受保护快照超过备份保留上限，无法创建恢复安全点。",
  invalid_backup: "所选数据库快照文件无效、版本不兼容或完整性校验未通过。",
  backup_file_unreadable: "指定的快照文件不存在或无法读取。",
  backup_path_not_regular_file: "指定的路径不是有效的快照文件。",
  backup_file_truncated: "快照文件为空或已截断。",
  backup_file_too_large: "快照文件超过 2 GiB 恢复上限。",
  backup_invalid_magic: "快照文件头部校验失败，不是有效的 SQLite 数据库。",
  backup_sqlite_open_failed: "无法以 SQLite 数据库打开该快照。",
  backup_incompatible_version: "快照版本与当前数据库基线不一致。",
  backup_integrity_check_failed: "快照数据库完整性校验失败。",
  backup_missing_baseline_tables: "快照数据库缺少必需的基础表。",
  provider_instance_invalid:
    "Provider 实例配置无效，请检查可执行文件路径、密钥及预设参数。",
  provider_auth_failed: "Provider 认证失败，请检查 API 密钥或账号登录状态。",
  invalid_path: "目标路径格式无效或无法规范化。",
  unexpected_session:
    "底层原生会话标识不匹配或状态异常，请新建线程或重新导入后重试。",
  database_error: "本地数据库读写失败，请检查磁盘状态或重启 Pamu。",
  io_error: "本地文件读写失败，请检查文件权限或磁盘状态。",
  git_command_failed: "Git 命令执行失败，请查看仓库状态与错误详情后重试。",
  terminal_spawn_failed: "无法启动终端进程，请检查默认 Shell 配置及系统环境。",
  diagnostic_bundle_failed:
    "诊断包导出失败，请检查目标目录权限和磁盘空间后重试。",
  invalid_settings: "桌面设置值无效，请检查后重新保存。",
  settings_io_error: "读写本地设置文件失败，请检查用户数据目录权限。",
  credential_vault_unreadable:
    "无法解密本地凭据库（主密钥缺失或 secrets.enc 已损坏）。请前往「设置 → 数据与存储 → 重置凭据库」安全重置后重新配置凭据。",
  host_open_failed: "系统宿主未能打开目标应用、文件夹或外部编辑器。",
  dialog_failed: "无法打开系统原生文件或目录选择对话框。",
  subscription_conflict: "当前线程的实时事件流已存在冲突订阅，请刷新后重试。",
  subscription_state_unavailable: "无法初始化线程实时事件订阅状态，请重试。",
  host_command_failed: "桌面宿主命令执行失败，请查看错误详情或日志。",
  unknown_failure: "发生未预期错误，请保留 Pamu 错误编号以便排查。",
  git_write_lease_busy:
    "当前工作区有正在执行的 Agent 写入轮次，请等待完成或停止后再执行 Git 写操作。",
  git_unavailable: "当前环境未检测到可用的本机 git CLI。",
  git_not_repository: "当前工作区不在 Git 仓库内。",
  git_empty_commit_message: "提交说明不能为空。",
  git_index_locked: "Git 索引正被其他进程占用（index.lock），请稍后重试。",
  git_invalid_path: "包含无效或越界的 Git 文件路径。",
  git_push_no_remote: "当前仓库尚未配置任何远端（remote），无法推送。",
  git_push_detached_head:
    "当前处于游离 HEAD 状态，请先切换到本地分支后再推送。",
  git_push_default_branch_confirmation_required:
    "向默认分支推送前需要显式二次确认。",
  git_push_auth_failed:
    "Git 远端身份验证失败，请检查本机 SSH 密钥或 Git 凭据助手登录态。",
  git_push_permission_denied:
    "当前账号没有向该远端分支推送的权限，请检查仓库权限设置。",
  git_push_non_fast_forward:
    "远端分支已有更新提交（non-fast-forward），请先拉取合并后再推送。",
  git_push_remote_rejected:
    "远端仓库拒绝了本次推送，请检查保护分支或服务端钩子规则。",
  git_push_timeout: "Git 推送超时（超过 5 分钟），已终止进程并清理现场。",
  git_push_cancelled: "已取消本次 Git 推送。",
  git_push_failed: "Git 推送失败，请查看诊断信息后重试。",
  pull_request_unsupported_host:
    "当前远端托管平台暂不支持内置 PR 集成，请通过浏览器对比链接手动创建。",
  pull_request_gh_not_installed:
    "未检测到本机 GitHub CLI（gh），请先安装并登录 gh 后重试。",
  pull_request_gh_unauthenticated:
    "本机 GitHub CLI（gh）尚未登录该主机，请先运行 gh auth login 后重试。",
  pull_request_permission_denied:
    "当前 GitHub CLI（gh）登录账号缺少执行该 PR 操作的权限。",
  pull_request_branch_not_pushed:
    "当前分支尚未推送到远端，请先推送分支后再创建 PR。",
  pull_request_head_equals_base:
    "PR 源分支不能与目标基础分支相同，请选择其他目标分支。",
  pull_request_empty_title: "PR 标题不能为空。",
  pull_request_timeout: "GitHub CLI（gh）命令执行超时，请稍后重试。",
  pull_request_command_failed: "执行 PR 操作失败，请查看详情后重试。",
  checkpoint_not_found: "找不到对应的工作区检查点记录。",
  checkpoint_unavailable:
    "该工作区检查点快照已不可用或已被清理，无法查看差异或恢复。",
  checkpoint_selection_empty: "请至少选择一个文件后再执行检查点恢复。",
  checkpoint_conflict_confirmation_required:
    "所选文件包含外部后续修改，需要显式确认覆盖后才能恢复。",
  checkpoint_restore_blocked:
    "当前线程或执行根目录存在冲突操作，暂时无法执行检查点恢复。",
  checkpoint_restore_failed:
    "执行检查点恢复时发生错误，系统已尝试回退到恢复前状态。",
  terminal_execution_root_limit_reached:
    "当前执行根目录活跃终端会话数量已达上限（最多 4 个），请先停止或关闭不再使用的终端。",
  terminal_global_limit_reached: "全局活跃终端会话数量已达上限（最多 8 个）。",
  terminal_write_too_large: "单次终端输入不能超过 64 KiB。",
  terminal_not_found: "终端会话不存在。",
  terminal_not_running: "终端会话当前未在运行。",
  terminal_invalid_size: "终端行列尺寸无效。",
  terminal_invalid_shell: "终端 Shell 配置无效，请检查设置中的路径。",
  workspace_entry_not_found: "找不到指定的工作区文件或目录。",
  workspace_path_not_file: "目标路径不是文件。",
  workspace_path_not_directory: "目标路径不是目录。",
  workspace_entry_unreadable: "无法读取指定的工作区文件或目录。",
  invalid_workspace_path: "工作区路径越界或包含不允许访问的路径。",
  invalid_workspace_reference:
    "包含无效的工作区引用，请移除或恢复目标文件后重试。",
  attachment_count_limit_exceeded: "单次提交最多可附带 8 个附件。",
  attachment_size_limit_exceeded: "单次提交附件合计体积不能超过 50 MiB。",
  attachment_not_found: "待发送附件不存在或已过期，请重新添加。",
  attachment_cancelled: "已取消附件接入。",
  attachment_invalid: "附件无效或无法读取。",
  archived_thread_read_only: "已归档线程为只读状态，请先恢复后再发送消息。",
  archived_thread_cannot_pin: "已归档线程无法置顶。",
  active_turn_cannot_archive:
    "线程有正在执行的轮次或待处理交互，请先停止后再归档。",
  thread_not_found: "线程不存在。",
  turn_in_progress: "线程已有正在执行的轮次。",
  turn_not_active: "轮次已经结束或不存在。",
  subagent_not_active: "该子 Agent 已结束或不存在。",
  subagent_cancel_unsupported: "当前 Provider 或该子 Agent 暂不支持单独停止。",
  turn_not_found: "轮次不存在。",
  turn_item_not_found: "轮次项不存在或不包含按需详情。",
  request_closed: "交互请求已经关闭或不存在。",
  invalid_reply: "回复与交互请求不匹配。",
  empty_message: "请输入消息。",
  empty_thread_title: "线程标题不能为空。",
  thread_title_too_long: "线程标题不能超过 120 个字符。",
  command_conflict: "命令 ID 已用于其他消息。",
  workspace_not_found: "请选择有效的工作区目录。",
  workspace_has_threads: "该工作区仍有线程，无法直接移除。",
  workspace_limit_reached: "已登记的工作区数量已达上限。",
  invalid_worktree_directory:
    "受管 Worktree 根目录无效，请选择非磁盘或文件系统根目录的绝对路径。",
  invalid_execution_root: "执行根目录无效或不属于当前工作区。",
  worktree_root_unavailable: "该线程关联的 Worktree 目录在磁盘上已不可用。",
  worktree_not_managed: "目标路径不是当前工作区的受管 Worktree。",
  worktree_invalid_start_ref:
    "所选起点分支或提交无效，请重新选择有效的起点引用。",
  worktree_start_ref_missing_subdir:
    "所选起点提交中不存在当前工作区对应的子目录，无法创建 Worktree。",
  worktree_invalid_branch_name:
    "自定义分支名不符合 Git 命名规则，请修改后重试。",
  worktree_branch_already_exists:
    "目标分支名已存在或与现有分支命名空间冲突，请更换分支名。",
  worktree_branch_not_found:
    "该线程记录的本地分支已不存在，无法从分支重建 Worktree。",
  worktree_branch_in_use: "该本地分支已在其他 Worktree 中检出，无法重复检出。",
  worktree_create_timeout:
    "创建受管 Worktree 超时（超过 120 秒），已自动终止并回滚。",
  worktree_create_cancelled: "已取消创建受管 Worktree，半成品目录已清理。",
  worktree_removing: "该受管 Worktree 正在移除中，暂不可发起新操作。",
  worktree_busy: "该受管 Worktree 正被活跃轮次或终端占用，请先结束占用后重试。",
  worktree_dirty:
    "该受管 Worktree 存在未提交或未跟踪改动，需要勾选强制移除确认后再操作。",
  worktree_locked:
    "该受管 Worktree 处于锁定状态，需要勾选强制移除确认后再操作。",
  worktree_has_submodules:
    "该受管 Worktree 包含已初始化子模块，需要勾选强制移除确认后再操作。",
  worktree_removal_failed:
    "移除受管 Worktree 失败，请关闭占用该目录的程序后重试。",
  provider_instance_not_found: "找不到指定的 Provider 实例。",
  provider_instance_deleted:
    "该线程绑定的 Provider 实例已被删除，历史记录仍可只读查看，但无法继续发送消息。",
  provider_instance_disabled:
    "该线程绑定的 Provider 实例当前已禁用，请先在设置中启用后再发送消息。",
  provider_instance_limit_reached: "Provider 实例数量已达上限（最多 64 个）。",
  unknown_provider: "当前 Provider 未接入。",
  invalid_server_url: "请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址。",
  connection_unavailable: "Provider 连接当前无法接收命令。",
  invalid_history_cursor: "历史分页游标无效。",
  database_in_use: "已有一个 Pamu 进程打开此数据库。",
  unsupported_data_version:
    "本地数据来自更高版本的 Pamu，请升级 Pamu 后再打开。",
  shutting_down: "Pamu 正在退出。",
  main_window_required: "仅主窗口允许调用该宿主能力。",
  invalid_external_url: "仅允许打开格式有效的 http、https 或 mailto 链接。",
  updater_unavailable: "更新服务尚未初始化。",
  diagnostic_bundle_budget_too_small:
    "诊断包体积上限过小，无法写入基础诊断清单，请清理磁盘或调大上限后重试。",
  compaction_unsupported: "当前 Provider 不支持原生上下文压缩。",
  compaction_empty_thread: "当前线程尚无已完成轮次，无需压缩上下文。",
  compaction_already_queued: "当前线程已有一项排队等待执行的上下文压缩。",
  compaction_in_progress: "当前线程正在执行上下文压缩，请稍候。",
  compaction_timeout: "上下文压缩执行超时，请稍后重试。",
  compaction_failed: "上下文压缩执行失败，请查看诊断信息后重试。",
  fork_unsupported: "当前 Provider 不支持线程分叉（Fork）。",
  fork_at_turn_unsupported:
    "当前 Provider 不支持从历史轮次分叉，仅支持从当前最新状态分叉。",
  fork_active_turn_blocked:
    "源线程存在正在执行的轮次或压缩任务，请等待完成或停止后再分叉。",
  fork_source_instance_unavailable:
    "源线程绑定的 Provider 实例当前不可用或已禁用，无法创建分叉线程。",
  fork_source_binding_missing:
    "源线程尚未绑定原生会话标识，请先完成至少一轮执行后再分叉。",
  fork_timeout: "创建分叉线程超时，请稍后重试。",
  fork_failed: "创建分叉线程失败，请查看诊断信息后重试。",
  native_session_list_unsupported:
    "当前 Provider 实例不支持扫描或导入外部原生会话。",
  native_session_scan_timeout: "扫描外部原生会话超时，请缩小范围后重试。",
  native_session_external_lock_held:
    "目标原生会话正在被外部 CLI 进程占用，请先关闭外部原生会话后再导入。",
  native_session_not_found:
    "找不到指定的外部原生会话文件，可能已被移动或清理。",
  native_session_already_bound:
    "该外部原生会话已被导入并绑定到现有 Pamu 线程，不能重复导入。",
  native_session_import_failed:
    "导入外部原生会话失败，请检查原生会话文件后重试。",
  provider_switch_active_turn_blocked:
    "当前线程存在正在执行的轮次或压缩任务，请先停止后再切换 Provider 实例。",
  provider_switch_target_unavailable:
    "目标 Provider 实例不存在、已禁用或当前不可用。",
  provider_switch_failed: "切换 Provider 实例失败，原有原生会话绑定保持不变。",
  context_handoff_not_found: "找不到对应的跨 Provider 上下文交接记录。",
  session_operation_not_ready: "该原生会话进阶操作尚未启用，将在后续版本接入。",
  marketplace_registry_unavailable:
    "无法连接官方 ACP 目录，当前已回退离线缓存或仅展示内置智能体。",
  marketplace_registry_invalid:
    "官方 ACP 目录数据校验未通过，已保留上次合法离线缓存。",
  marketplace_agent_not_found:
    "在设置 → Providers（智能体市场）中未找到目标条目。",
  acp_auth_method_unsupported:
    "当前 ACP 实例不支持所选认证方式，请刷新状态后重试。",
  external_mcp_limit_reached:
    "用户级外部 MCP 配置数量已达上限（最多 64 个），请移除不再使用的服务后重试。",
  external_mcp_not_found: "找不到指定的外部 MCP 服务。",
  external_mcp_invalid_config:
    "外部 MCP 或扩展配置无效，请检查命令、地址及请求头格式后重试。",
  external_mcp_untrusted:
    "该工作区外部 MCP 尚未授权，请先在设置页审查并授权后再连接或测试。",
  external_mcp_disabled:
    "该外部 MCP 服务当前已禁用，请先开启启用开关后再测试连接。",
  external_mcp_probe_failed:
    "外部 MCP 测试连接失败，请展开诊断详情查看失败阶段与日志。",
  external_mcp_probe_timeout:
    "外部 MCP 测试连接超时，请检查目标命令或网络连通性后重试。",
  workspace_extension_trust_limit_reached:
    "当前工作区的扩展授权记录已达上限（最多 256 条），请先撤销不再使用的授权后重试。",
  workspace_extension_trust_corrupt:
    "工作区扩展授权记录校验失败，Pamu 已按安全策略拒绝放行该工作区扩展。",
  workspace_extension_not_ready:
    "该工作区扩展或外部 MCP 能力尚未启用，将在后续步骤接入。",
} satisfies Record<CommandFailureCode, string>;

const enErrorCodes = {
  disk_full: "Physical disk space is exhausted. Free up disk space and retry.",
  corrupt_database:
    "The thread database is corrupted or unreadable. Restart Pamu to view native failure actions.",
  data_action_in_progress:
    "Pamu is exiting or exporting, restoring, or resetting data. Try again shortly.",
  unsafe_snapshot_target:
    "Choose a location outside Pamu's data directory to save the snapshot.",
  provider_instance_invalid:
    "Provider instance configuration is invalid. Check executable path, credentials, and preset settings.",
  provider_auth_failed:
    "Provider authentication failed. Check your API key or account sign-in status.",
  invalid_path: "The target path is invalid or cannot be normalized.",
  unexpected_session:
    "The underlying native session state or identifier did not match expectations. Start a new thread or re-import and try again.",
  database_error:
    "Local database read/write failed. Check disk health or restart Pamu.",
  io_error: "Local file I/O failed. Check file permissions or disk health.",
  git_command_failed:
    "Git command failed. Check repository state and error details, then retry.",
  terminal_spawn_failed:
    "Could not start the terminal process. Check the default shell setting and environment.",
  diagnostic_bundle_failed:
    "Could not export the diagnostic bundle. Check target permissions and disk space, then retry.",
  invalid_settings:
    "The desktop settings payload is invalid. Review the values and save again.",
  settings_io_error:
    "Could not read or write the local settings file. Check permissions on your data directory.",
  credential_vault_unreadable:
    "Could not decrypt the local credential vault (missing master key or corrupted secrets.enc). Open Settings -> Data & Storage -> Reset credential vault to reset it safely and re-enter your credentials.",
  host_open_failed:
    "The desktop host could not open the target application, folder, or external editor.",
  dialog_failed: "Could not open the native system file or folder dialog.",
  subscription_conflict:
    "A conflicting live event subscription is already active for this thread. Refresh and retry.",
  subscription_state_unavailable:
    "Could not initialize live thread subscription state. Please try again.",
  host_command_failed:
    "Desktop host command failed. Inspect error details or logs.",
  unknown_failure:
    "An unexpected error occurred. Keep the Pamu Error ID for troubleshooting.",
  snapshot_retention_exceeded:
    "Protected snapshots exceed the backup retention limit. A pre-restore safety snapshot cannot be created.",
  invalid_backup:
    "The selected database snapshot is invalid, incompatible, or failed integrity verification.",
  backup_file_unreadable:
    "The selected snapshot file does not exist or cannot be read.",
  backup_path_not_regular_file:
    "The selected path is not a regular snapshot file.",
  backup_file_truncated: "The snapshot file is empty or truncated.",
  backup_file_too_large: "The snapshot file exceeds the 2 GiB restore limit.",
  backup_invalid_magic:
    "The snapshot file failed header verification and is not a valid SQLite database.",
  backup_sqlite_open_failed:
    "Could not open the selected snapshot as a SQLite database.",
  backup_incompatible_version:
    "The snapshot schema version does not match the current database baseline.",
  backup_integrity_check_failed:
    "The snapshot database failed SQLite integrity verification.",
  backup_missing_baseline_tables:
    "The snapshot database is missing required baseline tables.",
  git_write_lease_busy:
    "An active agent write turn is running in this workspace. Wait for it to finish or stop it before running Git write operations.",
  git_unavailable: "No usable local git CLI was detected on this machine.",
  git_not_repository: "This workspace is not inside a Git repository.",
  git_empty_commit_message: "Commit message cannot be empty.",
  git_index_locked:
    "The Git index is locked by another process (index.lock). Please try again shortly.",
  git_invalid_path:
    "The request contains an invalid or out-of-bounds Git file path.",
  git_push_no_remote:
    "No Git remote is configured for this repository. Add a remote before pushing.",
  git_push_detached_head:
    "Cannot push from a detached HEAD state. Switch to a local branch first.",
  git_push_default_branch_confirmation_required:
    "Explicit confirmation is required before pushing directly to the default branch.",
  git_push_auth_failed:
    "Git remote authentication failed. Check your local SSH key or Git credential helper.",
  git_push_permission_denied:
    "Permission denied while pushing to this remote repository.",
  git_push_non_fast_forward:
    "The remote branch contains newer commits (non-fast-forward). Pull or rebase before pushing.",
  git_push_remote_rejected:
    "The remote repository rejected this push. Check branch protection rules or server hooks.",
  git_push_timeout:
    "Git push timed out after 5 minutes and its subprocess tree was terminated.",
  git_push_cancelled: "Git push was cancelled.",
  git_push_failed: "Git push failed. Inspect the details and try again.",
  pull_request_unsupported_host:
    "Built-in pull request integration is not supported for this host. Use the browser compare link instead.",
  pull_request_gh_not_installed:
    "GitHub CLI (gh) was not detected on this machine. Install and authenticate gh to continue.",
  pull_request_gh_unauthenticated:
    "GitHub CLI (gh) is not logged into this host. Run `gh auth login` and retry.",
  pull_request_permission_denied:
    "Your authenticated GitHub CLI (gh) account lacks permission for this pull request operation.",
  pull_request_branch_not_pushed:
    "Push the current branch to a remote before creating a pull request.",
  pull_request_head_equals_base:
    "The pull request head branch cannot match the target base branch.",
  pull_request_empty_title: "Pull request title cannot be empty.",
  pull_request_timeout: "GitHub CLI (gh) command timed out. Please try again.",
  pull_request_command_failed:
    "Pull request operation failed. Inspect the details and retry.",
  checkpoint_not_found: "The requested workspace checkpoint was not found.",
  checkpoint_unavailable:
    "This workspace checkpoint snapshot is no longer available or has been pruned.",
  checkpoint_selection_empty:
    "Select at least one file before running a checkpoint restore.",
  checkpoint_conflict_confirmation_required:
    "Selected files include externally modified files. Confirm overwrite before restoring.",
  checkpoint_restore_blocked:
    "Checkpoint restore is currently blocked by an active operation on this thread or execution root.",
  checkpoint_restore_failed:
    "Checkpoint restore failed. Pamu attempted to roll back to the pre-restore state.",
  terminal_execution_root_limit_reached:
    "This execution root has reached the maximum of 4 active terminal sessions. Stop or close an unused terminal first.",
  terminal_global_limit_reached:
    "The global limit of 8 active terminal sessions has been reached.",
  terminal_write_too_large:
    "A single terminal input write cannot exceed 64 KiB.",
  terminal_not_found: "The terminal session no longer exists.",
  terminal_not_running: "The terminal session is not currently running.",
  terminal_invalid_size: "Terminal dimensions are invalid.",
  terminal_invalid_shell:
    "Terminal shell configuration is invalid. Check the shell path in Settings.",
  workspace_entry_not_found:
    "The requested workspace file or directory could not be found.",
  workspace_path_not_file: "The target workspace path is not a file.",
  workspace_path_not_directory: "The target workspace path is not a directory.",
  workspace_entry_unreadable:
    "Unable to read the requested workspace file or directory.",
  invalid_workspace_path:
    "The workspace path is outside the allowed workspace boundary.",
  invalid_workspace_reference:
    "One or more workspace references are invalid. Remove or restore the target files and try again.",
  attachment_count_limit_exceeded:
    "A single turn can include at most 8 attachments.",
  attachment_size_limit_exceeded:
    "Total attachment size for a single turn cannot exceed 50 MiB.",
  attachment_not_found:
    "A pending attachment is missing or expired. Please attach it again.",
  attachment_cancelled: "Attachment staging was cancelled.",
  attachment_invalid: "The attachment is invalid or could not be read.",
  archived_thread_read_only:
    "Archived threads are read-only. Restore the thread before sending messages.",
  archived_thread_cannot_pin: "Archived threads cannot be pinned.",
  active_turn_cannot_archive:
    "This thread has an active turn or pending interaction. Stop it before archiving.",
  thread_not_found: "Thread not found.",
  turn_in_progress: "This thread already has a turn in progress.",
  turn_not_active: "This turn has already ended or does not exist.",
  subagent_not_active: "This subagent is no longer active or does not exist.",
  subagent_cancel_unsupported:
    "Individual cancellation is not supported for this provider or subagent.",
  turn_not_found: "Turn not found.",
  turn_item_not_found:
    "The turn item does not exist or has no on-demand detail.",
  request_closed:
    "This interaction request is already closed or no longer exists.",
  invalid_reply: "The reply does not match the pending interaction request.",
  empty_message: "Please enter a message.",
  empty_thread_title: "Thread title cannot be empty.",
  thread_title_too_long: "Thread title cannot exceed 120 characters.",
  command_conflict: "This command ID was already used for another message.",
  workspace_not_found: "Please choose a valid workspace directory.",
  workspace_has_threads:
    "This workspace still has threads and cannot be removed directly.",
  workspace_limit_reached:
    "The maximum number of registered workspaces has been reached.",
  invalid_worktree_directory:
    "The managed worktree root directory is invalid. Choose a non-root absolute path.",
  invalid_execution_root:
    "The execution root is invalid or does not belong to this workspace.",
  worktree_root_unavailable:
    "The worktree directory bound to this thread is no longer available on disk.",
  worktree_not_managed:
    "The target path is not a Pamu-managed worktree for this workspace.",
  worktree_invalid_start_ref:
    "The selected start branch or commit is invalid. Choose another start ref and try again.",
  worktree_start_ref_missing_subdir:
    "The selected start commit does not contain this workspace subdirectory.",
  worktree_invalid_branch_name:
    "The custom branch name is not a valid Git branch name.",
  worktree_branch_already_exists:
    "A branch with that name already exists or conflicts with an existing branch namespace.",
  worktree_branch_not_found:
    "The local branch recorded for this thread no longer exists, so the worktree cannot be rebuilt.",
  worktree_branch_in_use:
    "That local branch is already checked out in another worktree.",
  worktree_create_timeout:
    "Creating the managed worktree timed out after 120 seconds and was rolled back.",
  worktree_create_cancelled:
    "Managed worktree creation was cancelled and partial artifacts were cleaned up.",
  worktree_removing:
    "This managed worktree is currently being removed and cannot accept new operations.",
  worktree_busy:
    "This managed worktree is busy with an active turn or terminal.",
  worktree_dirty:
    "This managed worktree has uncommitted or untracked changes. Confirm force removal to discard them.",
  worktree_locked:
    "This managed worktree is locked. Confirm force removal to unlock and remove it.",
  worktree_has_submodules:
    "This managed worktree contains initialized submodules. Confirm force removal to proceed.",
  worktree_removal_failed:
    "Failed to remove the managed worktree. Close any applications using the folder and retry.",
  provider_instance_not_found:
    "The specified Provider instance could not be found.",
  provider_instance_deleted:
    "The Provider instance bound to this thread was deleted. History remains read-only, but new messages cannot be sent.",
  provider_instance_disabled:
    "The Provider instance bound to this thread is disabled. Enable it in Settings before sending messages.",
  provider_instance_limit_reached:
    "The maximum limit of 64 Provider instances has been reached.",
  unknown_provider: "This Provider is not supported.",
  invalid_server_url:
    "Please enter a valid HTTP or HTTPS server URL supported by this Provider.",
  connection_unavailable:
    "The Provider connection cannot accept commands right now.",
  invalid_history_cursor: "The history pagination cursor is invalid.",
  database_in_use: "Another Pamu process already has this database open.",
  unsupported_data_version:
    "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening.",
  shutting_down: "Pamu is shutting down.",
  main_window_required:
    "Only the main desktop window may invoke this host capability.",
  invalid_external_url:
    "Only well-formed http, https, or mailto links may be opened.",
  updater_unavailable: "The update service is not initialized yet.",
  diagnostic_bundle_budget_too_small:
    "The diagnostic bundle size budget is too small to hold the base manifest. Free disk space or raise the limit and try again.",
  compaction_unsupported:
    "This Provider does not support native context compaction.",
  compaction_empty_thread: "This thread has no completed turns to compact yet.",
  compaction_already_queued:
    "A context compaction is already queued for this thread.",
  compaction_in_progress:
    "Context compaction is already in progress for this thread.",
  compaction_timeout: "Context compaction timed out. Please try again later.",
  compaction_failed:
    "Context compaction failed. Inspect the diagnostics and retry.",
  fork_unsupported: "This Provider does not support forking threads.",
  fork_at_turn_unsupported:
    "This Provider only supports forking from the latest state, not from an earlier turn.",
  fork_active_turn_blocked:
    "Wait for active turns or compactions on the source thread to finish before forking.",
  fork_source_instance_unavailable:
    "The Provider instance bound to the source thread is disabled or unavailable.",
  fork_source_binding_missing:
    "The source thread has no native session binding yet. Complete at least one turn before forking.",
  fork_timeout: "Forking the native session timed out. Please try again.",
  fork_failed: "Failed to fork the thread. Inspect the details and retry.",
  native_session_list_unsupported:
    "This Provider instance does not support scanning or importing external native sessions.",
  native_session_scan_timeout:
    "Scanning external native sessions timed out. Narrow the workspace filter and retry.",
  native_session_external_lock_held:
    "This native session is currently open in an external CLI process. Close the external native session before importing.",
  native_session_not_found:
    "The requested external native session could not be found on disk.",
  native_session_already_bound:
    "This external native session is already bound to an existing Pamu thread.",
  native_session_import_failed:
    "Failed to import the external native session. Inspect the native session file and retry.",
  provider_switch_active_turn_blocked:
    "Wait for active turns or compactions to finish before switching the Provider instance.",
  provider_switch_target_unavailable:
    "The target Provider instance does not exist, is disabled, or is currently unavailable.",
  provider_switch_failed:
    "Switching the Provider instance failed; the previous native session binding remains unchanged.",
  context_handoff_not_found:
    "The requested cross-Provider context handoff record was not found.",
  session_operation_not_ready:
    "This native session operation is not enabled yet.",
  marketplace_registry_unavailable:
    "Could not reach the official ACP Registry; falling back to the cached catalog or built-in agents.",
  marketplace_registry_invalid:
    "The official ACP Registry payload failed validation; the last valid offline cache has been kept.",
  marketplace_agent_not_found:
    "The requested agent was not found in Settings → Providers (Agent Marketplace).",
  acp_auth_method_unsupported:
    "This ACP instance does not support the requested authentication method.",
  external_mcp_limit_reached:
    "The maximum limit of 64 user-level external MCP servers has been reached. Remove an unused server and try again.",
  external_mcp_not_found:
    "The specified external MCP server could not be found.",
  external_mcp_invalid_config:
    "The external MCP or extension configuration is invalid. Check the command, URL, and header format.",
  external_mcp_untrusted:
    "This workspace external MCP server has not been authorized yet. Review and authorize it in Settings first.",
  external_mcp_disabled:
    "This external MCP server is currently disabled. Enable it before testing the connection.",
  external_mcp_probe_failed:
    "External MCP connection test failed. Open diagnostics to inspect the failure stage and redacted stderr.",
  external_mcp_probe_timeout:
    "External MCP connection test timed out. Check the server command or network reachability and retry.",
  workspace_extension_trust_limit_reached:
    "This workspace has reached the limit of 256 extension trust records. Revoke unused grants and try again.",
  workspace_extension_trust_corrupt:
    "Workspace extension trust storage failed integrity checks. Pamu refused to authorize workspace extensions (fail-closed).",
  workspace_extension_not_ready:
    "This workspace extension or external MCP capability is not enabled yet.",
} satisfies Record<CommandFailureCode, string>;

export const errorsLocale = defineLocaleBundle({
  "zh-CN": {
    errors: {
      title: "操作未能完成",
      notificationsRegion: "通知",
      dismiss: "关闭提示",
      exportThreadFailed: "导出线程失败，请检查目标目录写入权限后重试。",
      sendTurnFailed: "发送消息失败，草稿已保留，请重试。",
      respondInteractionFailed: "提交交互响应失败，请重试。",
      interruptTurnFailed: "停止当前轮次失败，请重试。",
      cancelSubagentFailed: "停止子 Agent 失败，请重试。",
      loadSettingsFailed: "无法读取桌面设置，当前使用默认配置。",
      saveSettingsFailed: "无法保存设置更改，请检查用户数据目录权限后重试。",
      loadDraftFailed: "无法从本地数据库加载该线程的未发送草稿。",
      saveDraftFailed: "无法将未发送草稿保存到本地数据库。",
      openLogDirFailed: "无法打开本地日志目录。",
      revealPathFailed: "无法在系统文件管理器中打开目标路径。",
      gitWatchFailed: "无法启动工作区 Git 状态监听，请手动刷新变更视图。",
      windowControlFailed: "无法执行桌面窗口控制操作。",
      refreshExtensionsFailed:
        "刷新工作区规则、技能或外部 MCP 状态失败，请重试。",
      pickExecutableFailed: "无法打开系统文件选择对话框。",
      pickWorkspaceFailed: "无法打开系统目录选择对话框。",
      registerWorkspaceFailed: "无法登记所选工作区目录，请确认该目录可访问。",
      relocateWorkspaceFailed: "无法重新定位该工作区，请确认目标目录有效。",
      removeWorkspaceFailed: "无法移除工作区。",
      createThreadFailed: "无法创建线程，请检查工作区与 Provider 配置。",
      forkThreadFailed: "分叉线程失败，请检查工作区与 Provider 状态后重试。",
      renameThreadFailed: "重命名线程失败，请重试。",
      pinThreadFailed: "更新线程置顶状态失败，请重试。",
      archiveThreadFailed: "归档线程失败，请先停止在途轮次后重试。",
      restoreThreadFailed: "恢复线程失败，请重试。",
      previewDeleteFailed: "无法获取删除影响信息，请重试。",
      deleteThreadFailed: "删除线程失败，请重试。",
      openDocsFailed: "无法在系统浏览器中打开官方文档。",
      openExternalEditorFailed:
        "无法启动外部编辑器，请在设置中检查编辑器路径配置。",
      streamSyncStalled: "事件流同步滞后，未能追平最新状态，请重试。",
      withErrorId: "{{message}}\nPamu 错误编号：{{errorId}}",
      codes: zhErrorCodes,
    },
  },
  "en-US": {
    errors: {
      title: "Action could not be completed",
      notificationsRegion: "Notifications",
      dismiss: "Dismiss",
      exportThreadFailed:
        "Could not export this thread. Check write permissions and try again.",
      sendTurnFailed:
        "Could not send the message. Your draft has been kept so you can retry.",
      respondInteractionFailed:
        "Could not submit the interaction response. Please try again.",
      interruptTurnFailed: "Could not interrupt the active turn.",
      cancelSubagentFailed: "Could not stop the subagent. Please try again.",
      loadSettingsFailed:
        "Could not read desktop settings; using defaults for now.",
      saveSettingsFailed:
        "Could not save settings; check permissions on your data directory.",
      loadDraftFailed:
        "Could not load the saved draft for this thread from the local database.",
      saveDraftFailed: "Could not save your draft to the local database.",
      openLogDirFailed: "Could not open the local log directory.",
      revealPathFailed:
        "Could not reveal the target path in your system file manager.",
      gitWatchFailed:
        "Could not start the Git status file watcher; use manual refresh in the Changes pane.",
      windowControlFailed: "Could not complete the desktop window action.",
      refreshExtensionsFailed:
        "Could not refresh workspace rules, skills, or external MCP status. Please retry.",
      pickExecutableFailed: "Could not open the system file picker.",
      pickWorkspaceFailed: "Could not open the system folder picker.",
      registerWorkspaceFailed:
        "Could not register the selected workspace folder.",
      relocateWorkspaceFailed:
        "Could not relocate this workspace; check that the target folder exists.",
      removeWorkspaceFailed: "Could not remove this workspace.",
      createThreadFailed:
        "Could not create a thread; check the workspace and provider settings.",
      forkThreadFailed:
        "Could not fork this thread. Check workspace and provider status and try again.",
      renameThreadFailed: "Could not rename this thread. Please try again.",
      pinThreadFailed: "Could not update pin state. Please try again.",
      archiveThreadFailed:
        "Could not archive this thread. Stop any active turn and try again.",
      restoreThreadFailed: "Could not restore this thread. Please try again.",
      previewDeleteFailed:
        "Could not inspect deletion impact. Please try again.",
      deleteThreadFailed: "Could not delete this thread. Please try again.",
      openDocsFailed:
        "Could not open the official documentation link in your browser.",
      openExternalEditorFailed:
        "Could not launch the external editor; check the editor path in Settings.",
      streamSyncStalled:
        "Stream synchronization stalled behind newer events. Please retry.",
      withErrorId: "{{message}}\nPamu Error ID: {{errorId}}",
      codes: enErrorCodes,
    },
  },
});
