/**
 * Bilingual copy for cross-cutting command failures and structured IPC error codes.
 * Shared across UI features and assembled by `i18n/index.ts`.
 */
import type { CommandFailureCode } from "@pamu/contracts";
import { defineLocaleBundle } from "./bundle";

const zhErrorCodes = {
  disk_full: "磁盘可用空间不足，请释放空间后重试。",
  corrupt_database: "对话数据库已损坏或无法读取，请重启 Pamu 查看修复提示。",
  data_action_in_progress: "正在退出或执行备份、恢复、重置，请稍后重试。",
  unsafe_snapshot_target: "请选择 Pamu 用户数据目录之外的位置保存快照。",
  snapshot_retention_exceeded: "受保护的快照已达上限，请先清理部分快照后再试。",
  invalid_backup: "所选数据库快照文件无效、版本不兼容或未通过完整性校验。",
  backup_file_unreadable: "指定的快照文件不存在或无法读取。",
  backup_path_not_regular_file: "指定的路径不是有效的快照文件。",
  backup_file_truncated: "快照文件为空或已损坏截断。",
  backup_file_too_large: "快照文件超过 2 GB 恢复上限。",
  backup_invalid_magic: "快照文件格式无效，不是有效的 Pamu 备份文件。",
  backup_sqlite_open_failed: "无法打开该备份快照文件，文件可能已损坏。",
  backup_incompatible_version: "快照版本与当前数据库版本不一致。",
  backup_integrity_check_failed: "快照数据库完整性校验失败。",
  backup_missing_baseline_tables: "快照数据库缺少必需的数据表。",
  provider_instance_invalid:
    "智能体配置无效，请检查可执行文件路径、密钥及参数。",
  provider_auth_failed: "智能体认证失败，请检查 API 密钥或账号登录状态。",
  invalid_path: "目标路径格式无效或无法解析。",
  unexpected_session:
    "外部对话标识不匹配或状态异常，请新建对话或重新导入后重试。",
  database_error: "本地数据库读写失败，请检查磁盘状态或重启 Pamu。",
  io_error: "本地文件读写失败，请检查文件权限或磁盘状态。",
  git_command_failed: "Git 命令执行失败，请查看仓库状态与错误详情后重试。",
  terminal_spawn_failed: "无法启动终端，请检查默认 Shell 配置及系统环境。",
  diagnostic_bundle_failed:
    "诊断包导出失败，请检查目标目录权限和磁盘空间后重试。",
  invalid_settings: "设置值无效，请检查后重新保存。",
  settings_io_error: "读写本地设置文件失败，请检查用户数据目录权限。",
  credential_vault_unreadable:
    "无法解密已保存凭据（主密钥缺失或 secrets.enc 已损坏）。请前往「设置 → 数据与备份 → 清除凭据」安全清除后重新填写。",
  host_open_failed: "无法打开目标应用、文件夹或外部编辑器。",
  dialog_failed: "无法打开系统文件或目录选择框。",
  subscription_conflict: "当前对话的实时更新连接出现冲突，请刷新后重试。",
  subscription_state_unavailable: "无法建立对话实时更新，请重试。",
  host_command_failed: "操作执行失败，请查看错误详情或日志。",
  unknown_failure: "发生未预期错误，请保留 Pamu 错误编号以便排查。",
  git_unavailable: "当前环境未检测到可用的本机 git 命令。",
  git_not_repository: "当前工作区不在 Git 仓库内。",
  git_empty_commit_message: "提交说明不能为空。",
  git_index_locked: "Git 索引正被其他进程占用（index.lock），请稍后重试。",
  git_invalid_path: "包含无效或越界的 Git 文件路径。",
  git_push_no_remote: "当前仓库尚未配置任何远端（remote），无法推送。",
  git_push_detached_head:
    "当前处于分离 HEAD 状态，请先切换到本地分支后再推送。",
  git_push_default_branch_confirmation_required:
    "向默认分支推送前需要再次确认。",
  git_push_auth_failed:
    "Git 远端身份验证失败，请检查本机 SSH 密钥或 Git 凭据登录状态。",
  git_push_permission_denied:
    "当前账号没有向该远端分支推送的权限，请检查仓库权限设置。",
  git_push_non_fast_forward: "远端分支已有更新提交，请先拉取合并后再推送。",
  git_push_remote_rejected:
    "远端仓库拒绝了本次推送，请检查保护分支或服务端钩子规则。",
  git_push_timeout: "Git 推送超时（超过 5 分钟），已停止操作并清理现场。",
  git_push_cancelled: "已取消本次 Git 推送。",
  text_generation_cancelled: "已取消 AI 内容生成。",
  steer_not_supported: "当前智能体不支持在回复进行中直接引导。",
  steer_limit_reached: "本次回复的实时引导已达上限（最多 16 条）。",
  invalid_steer_payload:
    "实时引导内容无效、超出长度限制，或包含斜杠命令/技能。",
  git_push_failed: "Git 推送失败，请查看诊断信息后重试。",
  pull_request_unsupported_host:
    "当前远端托管平台暂不支持内置 PR/MR 集成，请通过浏览器对比链接手动创建。",
  pull_request_gh_not_installed:
    "未检测到本机 GitHub CLI（gh），请先安装并登录 gh 后重试。",
  pull_request_gh_unauthenticated:
    "本机 GitHub CLI（gh）尚未登录该主机，请先运行 gh auth login 后重试。",
  pull_request_glab_not_installed:
    "未检测到本机 GitLab CLI（glab），请先安装并登录 glab 后重试。",
  pull_request_glab_unauthenticated:
    "本机 GitLab CLI（glab）尚未登录该主机，请先运行 glab auth login 后重试。",
  pull_request_permission_denied:
    "当前托管平台 CLI 登录账号缺少执行该拉取/合并请求操作的权限。",
  pull_request_branch_not_pushed:
    "当前分支尚未推送到远端，请先推送分支后再创建拉取/合并请求。",
  pull_request_head_equals_base:
    "源分支不能与目标基础分支相同，请选择其他目标分支。",
  pull_request_empty_title: "拉取/合并请求标题不能为空。",
  pull_request_invalid_reference:
    "PR / MR 编号或链接格式无效，请输入 #123、!45 或完整的 GitHub PR / GitLab MR 链接。",
  pull_request_not_found:
    "在远端仓库中找不到该 PR / MR，请确认编号、链接与访问权限后重试。",
  pull_request_repository_mismatch:
    "该 PR / MR 链接所属仓库与当前工作区的 Git 远端不匹配，请切换对应工作区或添加该远端。",
  pull_request_timeout: "拉取/合并请求 CLI 命令执行超时，请稍后重试。",
  pull_request_command_failed: "执行拉取/合并请求操作失败，请查看详情后重试。",
  checkpoint_not_found: "找不到对应的工作区检查点记录。",
  checkpoint_unavailable:
    "该工作区检查点快照已不可用或已被清理，无法查看差异或恢复。",
  checkpoint_selection_empty: "请至少选择一个文件后再执行检查点恢复。",
  checkpoint_conflict_confirmation_required:
    "所选文件包含外部后续修改，请确认覆盖后再恢复。",
  checkpoint_restore_blocked:
    "当前对话或工作目录正在执行其他操作，暂时无法恢复检查点。",
  checkpoint_restore_failed:
    "执行检查点恢复时发生错误，已尝试回退到恢复前状态。",
  terminal_global_limit_reached: "全部活跃终端会话数量已达上限（最多 64 个）。",
  terminal_write_too_large: "单次终端输入不能超过 64 KB。",
  terminal_not_found: "终端会话不存在。",
  terminal_not_running: "终端会话当前未在运行。",
  terminal_invalid_size: "终端行列尺寸无效。",
  terminal_invalid_shell: "终端 Shell 配置无效，请检查设置中的路径。",
  workspace_entry_not_found: "找不到指定的工作区文件或目录。",
  workspace_entry_already_exists: "目标路径已存在同名文件或目录。",
  workspace_path_not_file: "目标路径不是文件。",
  workspace_path_not_directory: "目标路径不是目录。",
  workspace_entry_unreadable: "无法读取指定的工作区文件或目录。",
  workspace_file_conflict:
    "文件在磁盘上已被外部修改，请选择覆盖保存或放弃更改并重新加载。",
  workspace_write_too_large:
    "文件超过 8 MB 内置编辑上限，请使用外部编辑器修改。",
  workspace_entry_unwritable: "无法保存工作区文件，请检查文件权限或磁盘状态。",
  invalid_workspace_path: "工作区路径越界或包含不允许访问的路径。",
  attachment_count_limit_exceeded: "单次发送最多可附带 32 个附件。",
  attachment_size_limit_exceeded: "单次发送附件合计体积不能超过 50 MB。",
  attachment_not_found: "待发送附件不存在或已过期，请重新添加。",
  attachment_cancelled: "已取消添加附件。",
  attachment_invalid: "附件无效或无法读取。",
  archived_thread_read_only: "已归档对话为只读状态，请先恢复后再发送消息。",
  archived_thread_cannot_pin: "已归档对话无法置顶。",
  active_turn_cannot_archive:
    "对话有正在执行的回复或待处理请求，请先停止后再归档。",
  thread_not_found: "对话不存在。",
  turn_in_progress: "对话已有正在执行的回复。",
  turn_not_active: "该回复已经结束或不存在。",
  subagent_not_active: "该子智能体已结束或不存在。",
  subagent_cancel_unsupported: "当前智能体或该子智能体暂不支持单独停止。",
  turn_not_found: "找不到该回复记录。",
  turn_item_not_found: "该回复内容不存在或没有更多详情。",
  request_closed: "该请求已经关闭或不存在。",
  invalid_reply: "填写的内容与当前请求不匹配。",
  empty_message: "请输入消息。",
  empty_thread_title: "对话标题不能为空。",
  thread_title_too_long: "对话标题不能超过 120 个字符。",
  scheduled_task_not_found: "找不到指定的定时任务。",
  scheduled_task_limit_reached: "定时任务数量已达上限（最多 100 个）。",
  scheduled_task_empty_title: "定时任务名称不能为空。",
  scheduled_task_title_too_long: "定时任务名称不能超过 120 个字符。",
  scheduled_task_invalid_schedule: "执行计划或指令内容无效，请检查后重试。",
  scheduled_task_past_once_time: "单次定时任务必须设置为未来的时间。",
  scheduled_task_invalid_gate_command:
    "前置检查命令无效或超过 2,048 个字符上限。",
  scheduled_task_already_running: "该定时任务当前正在运行，请稍后重试。",
  command_conflict: "这条消息可能已提交过，请刷新后重试。",
  workspace_not_found: "请选择有效的工作区目录。",
  workspace_limit_reached: "已登记的工作区数量已达上限。",
  invalid_worktree_directory:
    "工作副本目录无效，请选择非磁盘或文件系统根目录的完整路径。",
  invalid_execution_root: "工作目录无效或不属于当前工作区。",
  worktree_root_unavailable: "该对话关联的工作副本目录在磁盘上已不可用。",
  worktree_not_managed: "目标路径不是当前工作区的工作副本。",
  worktree_invalid_start_ref: "所选起点分支或提交无效，请重新选择有效的起点。",
  worktree_start_ref_missing_subdir:
    "所选起点提交中不存在当前工作区对应的子目录，无法创建工作副本。",
  worktree_invalid_branch_name:
    "自定义分支名不符合 Git 命名规则，请修改后重试。",
  worktree_branch_already_exists:
    "目标分支名已存在或与现有分支冲突，请更换分支名。",
  worktree_branch_not_found:
    "该对话记录的本地分支已不存在，无法从分支重建工作副本。",
  worktree_branch_in_use: "该本地分支已在其他工作副本中检出，无法重复检出。",
  worktree_create_timeout:
    "创建工作副本超时（超过 120 秒），已自动终止并回滚。",
  worktree_create_cancelled: "已取消创建工作副本，临时目录已清理。",
  worktree_removing: "该工作副本正在移除中，暂不可发起新操作。",
  worktree_busy:
    "该工作副本正被运行中的回复或创建任务占用，请先结束占用后重试。",
  worktree_dirty:
    "该工作副本存在未提交或未跟踪改动，需要勾选强制移除确认后再操作。",
  worktree_locked: "该工作副本处于锁定状态，需要勾选强制移除确认后再操作。",
  worktree_has_submodules:
    "该工作副本包含已初始化子模块，需要勾选强制移除确认后再操作。",
  worktree_removal_failed: "移除工作副本失败，请关闭占用该目录的程序后重试。",
  worktree_setup_unavailable:
    "当前工作副本没有可执行的 Setup 脚本配置，或配置校验未通过。",
  provider_instance_not_found: "找不到指定的智能体。",
  provider_instance_deleted:
    "该对话绑定的智能体已被删除，历史记录仍可只读查看，但无法继续发送消息。",
  provider_instance_disabled:
    "该对话绑定的智能体当前已禁用，请先在设置中启用后再发送消息。",
  provider_instance_limit_reached: "智能体数量已达上限（最多 64 个）。",
  unknown_provider: "当前不支持该智能体。",
  invalid_server_url: "请填写此智能体支持的 HTTP 或 HTTPS 服务地址。",
  connection_unavailable: "智能体连接当前无法接收命令。",
  invalid_history_cursor: "历史记录位置已失效，请刷新后重试。",
  database_in_use: "已有一个 Pamu 进程打开此数据库。",
  unsupported_data_version:
    "本地数据来自更高版本的 Pamu，请升级 Pamu 后再打开。",
  shutting_down: "Pamu 正在退出。",
  main_window_required: "仅主窗口允许执行此操作。",
  invalid_external_url: "仅允许打开格式有效的 http、https 或 mailto 链接。",
  updater_unavailable: "更新服务尚未初始化。",
  diagnostic_bundle_budget_too_small:
    "诊断包体积上限过小，无法写入基础诊断清单，请清理磁盘或调大上限后重试。",
  compaction_unsupported: "当前智能体不支持上下文压缩。",
  compaction_empty_thread: "当前对话尚无已完成回复，无需压缩上下文。",
  compaction_already_queued: "当前对话已有一项排队等待执行的上下文压缩。",
  compaction_in_progress: "当前对话正在执行上下文压缩，请稍候。",
  compaction_timeout: "上下文压缩执行超时，请稍后重试。",
  compaction_failed: "上下文压缩执行失败，请查看诊断信息后重试。",
  fork_unsupported: "当前智能体不支持对话分叉。",
  fork_at_turn_unsupported:
    "当前智能体不支持从历史回复分叉，仅支持从当前最新状态分叉。",
  fork_active_turn_blocked:
    "源对话存在正在执行的回复或压缩任务，请等待完成或停止后再分叉。",
  fork_git_operation_in_progress:
    "当前目录正处于合并、变基或其他 Git 流程中（或存在未解决冲突），请先完成后再携带未提交改动分叉。",
  fork_dirty_submodules_blocked:
    "当前目录包含存在未提交改动的子模块，暂不支持携带未提交改动分叉。",
  fork_source_instance_unavailable:
    "源对话绑定的智能体当前不可用或已禁用，无法创建分叉对话。",
  fork_source_binding_missing:
    "源对话尚未关联外部对话，请先完成至少一次回复后再分叉。",
  fork_timeout: "创建分叉对话超时，请稍后重试。",
  fork_failed: "创建分叉对话失败，请查看诊断信息后重试。",
  native_session_list_unsupported: "当前智能体不支持扫描或导入外部对话。",
  native_session_scan_timeout: "扫描外部对话超时，请缩小范围后重试。",
  native_session_external_lock_held:
    "该外部对话正在被其他命令行工具占用，请先关闭后再导入。",
  native_session_not_found: "找不到指定的外部对话文件，可能已被移动或清理。",
  native_session_already_bound:
    "该外部对话已被导入并关联到现有 Pamu 对话，不能重复导入。",
  native_session_import_failed: "导入外部对话失败，请检查文件后重试。",
  provider_switch_active_turn_blocked:
    "当前对话存在正在执行的回复或压缩任务，请先停止后再切换智能体。",
  provider_switch_target_unavailable: "目标智能体不存在、已禁用或当前不可用。",
  provider_switch_failed: "切换智能体失败，原有外部对话关联保持不变。",
  context_handoff_not_found: "找不到对应的跨智能体上下文交接记录。",
  session_operation_not_ready: "当前暂不支持该外部对话操作。",
  marketplace_registry_unavailable:
    "无法连接官方 ACP 目录，当前已使用离线缓存或仅展示内置智能体。",
  marketplace_registry_invalid:
    "官方 ACP 目录数据校验未通过，已保留上次有效离线缓存。",
  marketplace_agent_not_found: "在「设置 → 智能体市场」中未找到目标智能体。",
  acp_auth_method_unsupported:
    "当前 ACP 智能体不支持所选认证方式，请刷新状态后重试。",
  external_mcp_limit_reached:
    "外部 MCP 服务数量已达上限（最多 64 个），请移除不再使用的服务后重试。",
  external_mcp_not_found: "找不到指定的外部 MCP 服务。",
  external_mcp_invalid_config:
    "外部 MCP 或扩展配置无效，请检查命令、地址及请求头格式后重试。",
  external_mcp_disabled:
    "该外部 MCP 服务当前已禁用，请先开启启用开关后再测试连接。",
  external_mcp_probe_failed:
    "外部 MCP 测试连接失败，请展开诊断详情查看失败阶段与日志。",
  external_mcp_probe_timeout:
    "外部 MCP 测试连接超时，请检查目标命令或网络连通性后重试。",
  local_mcp_config_write_failed:
    "无法安全写入外部客户端配置文件，请检查文件格式与写入权限后重试。",
  followup_queue_full:
    "当前对话待发队列已满（最多 64 条），请发送或移除部分条目后重试。",
  followup_not_found: "找不到指定的待发追问条目，可能已发送或移除。",
  invalid_followup_payload:
    "排队发送的消息内容无效或超出长度上限，请精简后重试。",
  workspace_extension_not_ready: "当前暂不支持该工作区扩展或外部 MCP 操作。",
  skill_not_found: "在规范技能目录（.agents/skills）中找不到该技能。",
  skill_package_invalid:
    "所选目录或压缩包不是有效的技能包（须包含格式正确的 SKILL.md）。",
  skill_archive_too_large: "技能压缩包体积超过 32 MB 上限。",
  skill_unpacked_too_large: "技能解压或文件总大小超过 64 MB 上限。",
  skill_too_many_files: "技能包含的文件数量超过 500 个上限。",
  skill_depth_exceeded: "技能目录嵌套深度超过 8 层上限。",
  skill_unsafe_path:
    "技能包含不安全的路径、上级目录穿越或指向外部的符号链接，已拒绝导入。",
  skill_trash_failed:
    "无法将该技能移入系统回收站，请检查文件占用与权限后重试。",
  skill_registry_unavailable:
    "无法连接技能目录或返回数据无效（单次限制 15 秒 / 2 MB），请检查网络或代理后重试。",
  skill_remote_source_invalid:
    "仓库地址、分支或子路径格式无效，请填写 owner/repo 或公开的 GitHub / GitLab HTTPS 链接。",
  skill_remote_target_blocked:
    "目标地址或重定向被安全策略拦截（仅允许受信任公开主机与 HTTPS，最多 3 次跳转）。",
  skill_remote_download_failed:
    "下载技能压缩包失败，请确认仓库公开可访问、分支存在且网络连接正常。",
} satisfies Record<CommandFailureCode, string>;

const enErrorCodes = {
  disk_full: "Disk space is exhausted. Free up disk space and retry.",
  corrupt_database:
    "The chat database is corrupted or unreadable. Restart Pamu to view repair options.",
  data_action_in_progress:
    "Pamu is exiting or backing up, restoring, or resetting data. Try again shortly.",
  unsafe_snapshot_target:
    "Choose a location outside Pamu's data directory to save the snapshot.",
  provider_instance_invalid:
    "Agent configuration is invalid. Check the executable path, keys, and settings.",
  provider_auth_failed:
    "Agent authentication failed. Check your API key or account sign-in status.",
  invalid_path: "The target path is invalid or cannot be resolved.",
  unexpected_session:
    "The external chat identifier or state did not match expectations. Start a new chat or re-import and try again.",
  database_error:
    "Local database read/write failed. Check disk health or restart Pamu.",
  io_error: "Local file I/O failed. Check file permissions or disk health.",
  git_command_failed:
    "Git command failed. Check repository state and error details, then retry.",
  terminal_spawn_failed:
    "Could not start the terminal. Check the default shell setting and environment.",
  diagnostic_bundle_failed:
    "Could not export the diagnostic bundle. Check target permissions and disk space, then retry.",
  invalid_settings:
    "The settings values are invalid. Review them and save again.",
  settings_io_error:
    "Could not read or write the local settings file. Check permissions on your data directory.",
  credential_vault_unreadable:
    "Could not decrypt saved credentials (missing master key or corrupted secrets.enc). Open Settings → Data & backup → Clear credentials to reset safely and re-enter them.",
  host_open_failed:
    "Could not open the target application, folder, or external editor.",
  dialog_failed: "Could not open the system file or folder dialog.",
  subscription_conflict:
    "A conflicting live update connection is already active for this chat. Refresh and retry.",
  subscription_state_unavailable:
    "Could not initialize live updates for this chat. Please try again.",
  host_command_failed: "Action failed. Inspect error details or logs.",
  unknown_failure:
    "An unexpected error occurred. Keep the Pamu Error ID for troubleshooting.",
  snapshot_retention_exceeded:
    "Protected snapshots exceed the retention limit. A pre-restore safety snapshot cannot be created.",
  invalid_backup:
    "The selected database snapshot is invalid, incompatible, or failed integrity verification.",
  backup_file_unreadable:
    "The selected snapshot file does not exist or cannot be read.",
  backup_path_not_regular_file:
    "The selected path is not a valid snapshot file.",
  backup_file_truncated: "The snapshot file is empty or truncated.",
  backup_file_too_large: "The snapshot file exceeds the 2 GB restore limit.",
  backup_invalid_magic:
    "The snapshot file format is invalid and is not a valid backup file.",
  backup_sqlite_open_failed:
    "Could not open the selected backup file; it may be corrupted.",
  backup_incompatible_version:
    "The snapshot version does not match the current database version.",
  backup_integrity_check_failed:
    "The backup file failed integrity verification.",
  backup_missing_baseline_tables:
    "The snapshot database is missing required tables.",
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
    "Confirmation is required before pushing directly to the default branch.",
  git_push_auth_failed:
    "Git remote authentication failed. Check your local SSH key or Git credential helper.",
  git_push_permission_denied:
    "Permission denied while pushing to this remote repository.",
  git_push_non_fast_forward:
    "The remote branch has newer commits. Pull or rebase before pushing.",
  git_push_remote_rejected:
    "The remote repository rejected this push. Check branch protection rules or server hooks.",
  git_push_timeout: "Git push timed out after 5 minutes and was stopped.",
  git_push_cancelled: "Git push was cancelled.",
  text_generation_cancelled: "AI generation was cancelled.",
  steer_not_supported:
    "This agent does not support live steering during an active reply.",
  steer_limit_reached: "Live guidance limit reached for this reply (max 16).",
  invalid_steer_payload:
    "Live guidance is invalid, exceeds size limits, or includes slash commands or skills.",
  git_push_failed: "Git push failed. Inspect the details and try again.",
  pull_request_unsupported_host:
    "Built-in pull/merge request integration is not supported for this host. Use the browser compare link instead.",
  pull_request_gh_not_installed:
    "GitHub CLI (gh) was not detected on this machine. Install and authenticate gh to continue.",
  pull_request_gh_unauthenticated:
    "GitHub CLI (gh) is not logged into this host. Run `gh auth login` and retry.",
  pull_request_glab_not_installed:
    "GitLab CLI (glab) was not detected on this machine. Install and authenticate glab to continue.",
  pull_request_glab_unauthenticated:
    "GitLab CLI (glab) is not logged into this host. Run `glab auth login` and retry.",
  pull_request_permission_denied:
    "Your authenticated hosting CLI account lacks permission for this pull/merge request operation.",
  pull_request_branch_not_pushed:
    "Push the current branch to a remote before creating a pull/merge request.",
  pull_request_head_equals_base:
    "The source branch cannot match the target base branch.",
  pull_request_empty_title: "Pull/merge request title cannot be empty.",
  pull_request_invalid_reference:
    "Invalid PR or MR reference. Enter #123, !45, or a full GitHub PR / GitLab MR URL.",
  pull_request_not_found:
    "Pull request or merge request was not found on the remote host. Check the number, URL, and permissions.",
  pull_request_repository_mismatch:
    "This PR or MR URL belongs to a different repository than this workspace's Git remotes.",
  pull_request_timeout:
    "Pull/merge request CLI command timed out. Please try again.",
  pull_request_command_failed:
    "Pull/merge request operation failed. Inspect the details and retry.",
  checkpoint_not_found: "The requested workspace checkpoint was not found.",
  checkpoint_unavailable:
    "This workspace checkpoint snapshot is no longer available or has been pruned.",
  checkpoint_selection_empty:
    "Select at least one file before running a checkpoint restore.",
  checkpoint_conflict_confirmation_required:
    "Selected files include externally modified files. Confirm overwrite before restoring.",
  checkpoint_restore_blocked:
    "Checkpoint restore is currently blocked by an active operation in this chat or working folder.",
  checkpoint_restore_failed:
    "Checkpoint restore failed. Pamu attempted to roll back to the pre-restore state.",
  terminal_global_limit_reached:
    "The limit of 64 active terminal sessions has been reached.",
  terminal_write_too_large:
    "A single terminal input write cannot exceed 64 KB.",
  terminal_not_found: "The terminal session no longer exists.",
  terminal_not_running: "The terminal session is not currently running.",
  terminal_invalid_size: "Terminal dimensions are invalid.",
  terminal_invalid_shell:
    "Terminal shell configuration is invalid. Check the shell path in Settings.",
  workspace_entry_not_found:
    "The requested workspace file or directory could not be found.",
  workspace_entry_already_exists:
    "A file or folder already exists at that path.",
  workspace_path_not_file: "The target workspace path is not a file.",
  workspace_path_not_directory: "The target workspace path is not a directory.",
  workspace_entry_unreadable:
    "Unable to read the requested workspace file or directory.",
  workspace_file_conflict:
    "This file changed on disk since it was opened. Choose Overwrite or Discard & reload.",
  workspace_write_too_large:
    "File exceeds the 8 MB inline editing limit. Open it in an external editor to edit.",
  workspace_entry_unwritable:
    "Unable to save the workspace file. Check file permissions or disk space.",
  invalid_workspace_path:
    "The workspace path is outside the allowed workspace boundary.",
  attachment_count_limit_exceeded:
    "A single message can include at most 32 attachments.",
  attachment_size_limit_exceeded:
    "Total attachment size for a single message cannot exceed 50 MB.",
  attachment_not_found:
    "A pending attachment is missing or expired. Please attach it again.",
  attachment_cancelled: "Adding the attachment was cancelled.",
  attachment_invalid: "The attachment is invalid or could not be read.",
  archived_thread_read_only:
    "Archived chats are read-only. Restore the chat before sending messages.",
  archived_thread_cannot_pin: "Archived chats cannot be pinned.",
  active_turn_cannot_archive:
    "This chat has an active reply or pending request. Stop it before archiving.",
  thread_not_found: "Chat not found.",
  turn_in_progress: "This chat already has a reply in progress.",
  turn_not_active: "This reply has already ended or does not exist.",
  subagent_not_active: "This subagent is no longer active or does not exist.",
  subagent_cancel_unsupported:
    "Stopping this subagent individually is not supported for this agent.",
  turn_not_found: "Reply not found.",
  turn_item_not_found:
    "This reply entry does not exist or has no additional detail.",
  request_closed: "This request is already closed or no longer exists.",
  invalid_reply: "The submitted response does not match the pending request.",
  empty_message: "Please enter a message.",
  empty_thread_title: "Chat title cannot be empty.",
  thread_title_too_long: "Chat title cannot exceed 120 characters.",
  scheduled_task_not_found: "The scheduled task could not be found.",
  scheduled_task_limit_reached:
    "The maximum limit of 100 scheduled tasks has been reached.",
  scheduled_task_empty_title: "Scheduled task name cannot be empty.",
  scheduled_task_title_too_long:
    "Scheduled task name cannot exceed 120 characters.",
  scheduled_task_invalid_schedule:
    "The schedule configuration or prompt is invalid. Check your inputs and retry.",
  scheduled_task_past_once_time:
    "One-time scheduled tasks must be set to a future time.",
  scheduled_task_invalid_gate_command:
    "Pre-check command is invalid or exceeds the 2,048-character limit.",
  scheduled_task_already_running:
    "This scheduled task is already running. Try again after it finishes.",
  command_conflict: "This action ID was already used for another message.",
  workspace_not_found: "Please choose a valid workspace folder.",
  workspace_limit_reached:
    "The maximum number of registered workspaces has been reached.",
  invalid_worktree_directory:
    "The worktree copy root folder is invalid. Choose a non-root full path.",
  invalid_execution_root:
    "The working folder is invalid or does not belong to this workspace.",
  worktree_root_unavailable:
    "The worktree copy folder linked to this chat is no longer available on disk.",
  worktree_not_managed:
    "The target path is not a Pamu worktree copy for this workspace.",
  worktree_invalid_start_ref:
    "The selected start branch or commit is invalid. Choose another starting point and try again.",
  worktree_start_ref_missing_subdir:
    "The selected start commit does not contain this workspace subfolder.",
  worktree_invalid_branch_name:
    "The custom branch name is not a valid Git branch name.",
  worktree_branch_already_exists:
    "A branch with that name already exists or conflicts with an existing branch name.",
  worktree_branch_not_found:
    "The local branch recorded for this chat no longer exists, so the worktree copy cannot be rebuilt.",
  worktree_branch_in_use:
    "That local branch is already checked out in another worktree copy.",
  worktree_create_timeout:
    "Creating the worktree copy timed out after 120 seconds and was rolled back.",
  worktree_create_cancelled:
    "Worktree copy creation was cancelled and temporary files were cleaned up.",
  worktree_removing:
    "This worktree copy is currently being removed and cannot accept new actions.",
  worktree_busy:
    "This worktree copy is busy with an active reply or creation task.",
  worktree_dirty:
    "This worktree copy has uncommitted or untracked changes. Confirm force removal to discard them.",
  worktree_locked:
    "This worktree copy is locked. Confirm force removal to unlock and remove it.",
  worktree_has_submodules:
    "This worktree copy contains initialized submodules. Confirm force removal to proceed.",
  worktree_removal_failed:
    "Failed to remove the worktree copy. Close any apps using the folder and retry.",
  worktree_setup_unavailable:
    "This worktree copy does not have a valid setup script configuration to run.",
  provider_instance_not_found: "The specified agent could not be found.",
  provider_instance_deleted:
    "The agent linked to this chat was deleted. History remains read-only, but new messages cannot be sent.",
  provider_instance_disabled:
    "The agent linked to this chat is disabled. Enable it in Settings before sending messages.",
  provider_instance_limit_reached:
    "The maximum limit of 64 agents has been reached.",
  unknown_provider: "This agent is not supported.",
  invalid_server_url:
    "Please enter a valid HTTP or HTTPS server URL supported by this agent.",
  connection_unavailable:
    "The agent connection cannot accept commands right now.",
  invalid_history_cursor: "The history page position is invalid.",
  database_in_use: "Another Pamu process already has this database open.",
  unsupported_data_version:
    "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening.",
  shutting_down: "Pamu is shutting down.",
  main_window_required: "Only the main window can run this action.",
  invalid_external_url:
    "Only well-formed http, https, or mailto links may be opened.",
  updater_unavailable: "The update service is not initialized yet.",
  diagnostic_bundle_budget_too_small:
    "The diagnostic bundle size limit is too small to hold the base manifest. Free disk space or raise the limit and try again.",
  compaction_unsupported: "This agent does not support context compaction.",
  compaction_empty_thread: "This chat has no completed replies to compact yet.",
  compaction_already_queued:
    "A context compaction is already queued for this chat.",
  compaction_in_progress:
    "Context compaction is already in progress for this chat.",
  compaction_timeout: "Context compaction timed out. Please try again later.",
  compaction_failed:
    "Context compaction failed. Inspect the diagnostics and retry.",
  fork_unsupported: "This agent does not support forking chats.",
  fork_at_turn_unsupported:
    "This agent only supports forking from the latest state, not from an earlier reply.",
  fork_active_turn_blocked:
    "Wait for active replies or compactions in the source chat to finish before forking.",
  fork_git_operation_in_progress:
    "Finish the active Git merge, rebase, or conflict resolution in this folder before forking with uncommitted changes.",
  fork_dirty_submodules_blocked:
    "This folder contains submodules with uncommitted changes and cannot be forked with carried changes.",
  fork_source_instance_unavailable:
    "The agent linked to the source chat is disabled or unavailable.",
  fork_source_binding_missing:
    "The source chat is not linked to an external chat yet. Complete at least one reply before forking.",
  fork_timeout: "Forking the chat timed out. Please try again.",
  fork_failed: "Failed to fork the chat. Inspect the details and retry.",
  native_session_list_unsupported:
    "This agent does not support scanning or importing external chats.",
  native_session_scan_timeout:
    "Scanning external chats timed out. Narrow the workspace filter and retry.",
  native_session_external_lock_held:
    "This external chat is currently open in another CLI tool. Close it before importing.",
  native_session_not_found:
    "The requested external chat file could not be found on disk.",
  native_session_already_bound:
    "This external chat is already linked to an existing Pamu chat.",
  native_session_import_failed:
    "Failed to import the external chat. Inspect the file and retry.",
  provider_switch_active_turn_blocked:
    "Wait for active replies or compactions to finish before switching agents.",
  provider_switch_target_unavailable:
    "The target agent does not exist, is disabled, or is currently unavailable.",
  provider_switch_failed:
    "Switching agents failed; the previous external chat link remains unchanged.",
  context_handoff_not_found:
    "The requested cross-agent context handoff record was not found.",
  session_operation_not_ready:
    "This external chat operation is not currently available.",
  marketplace_registry_unavailable:
    "Could not reach the official agent catalog; falling back to the cached catalog or built-in agents.",
  marketplace_registry_invalid:
    "The official agent catalog data failed validation; the last valid offline cache has been kept.",
  marketplace_agent_not_found:
    "The requested agent was not found in Settings → Agent Marketplace.",
  acp_auth_method_unsupported:
    "This ACP agent does not support the selected authentication method.",
  external_mcp_limit_reached:
    "The maximum limit of 64 external MCP servers has been reached. Remove an unused server and try again.",
  external_mcp_not_found:
    "The specified external MCP server could not be found.",
  external_mcp_invalid_config:
    "The external MCP or extension configuration is invalid. Check the command, URL, and header format.",
  external_mcp_disabled:
    "This external MCP server is currently disabled. Enable it before testing the connection.",
  external_mcp_probe_failed:
    "External MCP connection test failed. Open diagnostics to inspect the failure stage and error output.",
  external_mcp_probe_timeout:
    "External MCP connection test timed out. Check the server command or network reachability and retry.",
  local_mcp_config_write_failed:
    "Could not safely update the external client config file. Check its syntax and write permissions, then try again.",
  followup_queue_full:
    "This chat's follow-up queue is full (up to 64 items). Send or remove items before adding more.",
  followup_not_found:
    "The specified queued follow-up could not be found; it may have already been sent or removed.",
  invalid_followup_payload:
    "The queued message is invalid or exceeds the size limit. Shorten it and try again.",
  workspace_extension_not_ready:
    "This workspace extension or external MCP action is not currently available.",
  skill_not_found: "That skill was not found in .agents/skills.",
  skill_package_invalid:
    "The selected folder or archive is not a valid skill package (a valid SKILL.md is required).",
  skill_archive_too_large: "Skill archive exceeds the 32 MB size limit.",
  skill_unpacked_too_large: "Skill contents exceed the 64 MB size limit.",
  skill_too_many_files: "Skill package exceeds the 500-file limit.",
  skill_depth_exceeded: "Skill folder nesting exceeds the 8-level depth limit.",
  skill_unsafe_path:
    "Skill package contains an unsafe path, traversal segment, or external symlink and was rejected.",
  skill_trash_failed:
    "Could not move the skill to the system Trash. Close any apps using those files and retry.",
  skill_registry_unavailable:
    "Could not reach the skills directory or its response was invalid (15 s / 2 MB limit). Check your network or proxy and retry.",
  skill_remote_source_invalid:
    "Invalid repository, branch, or subpath. Enter owner/repo or a public GitHub or GitLab HTTPS URL.",
  skill_remote_target_blocked:
    "The target address or redirect was blocked by security policy (trusted public HTTPS hosts only, max 3 hops).",
  skill_remote_download_failed:
    "Could not download the skill archive. Check that the repository is public, the branch exists, and your network is available.",
} satisfies Record<CommandFailureCode, string>;

export const errorsLocale = defineLocaleBundle({
  "zh-CN": {
    errors: {
      title: "操作未能完成",
      notificationsRegion: "通知",
      dismiss: "关闭提示",
      exportThreadFailed: "导出对话失败，请检查目标目录写入权限后重试。",
      sendTurnFailed: "发送消息失败，草稿已保留，请重试。",
      respondInteractionFailed: "提交答复失败，请重试。",
      interruptTurnFailed: "停止当前回复失败，请重试。",
      cancelSubagentFailed: "停止子智能体失败，请重试。",
      loadSettingsFailed: "无法读取设置，当前使用默认配置。",
      saveSettingsFailed: "无法保存设置更改，请检查用户数据目录权限后重试。",
      testProviderConnectionFailed:
        "连接测试请求失败，请检查凭据库状态后重试。",
      loadDraftFailed: "无法从本地数据库加载该对话的未发送草稿。",
      saveDraftFailed: "无法将未发送草稿保存到本地数据库。",
      openLogDirFailed: "无法打开本地日志目录。",
      revealPathFailed: "无法在系统文件管理器中打开目标路径。",
      gitWatchFailed: "无法启动工作区 Git 状态监听，请手动刷新变更视图。",
      windowControlFailed: "无法执行窗口操作。",
      refreshExtensionsFailed:
        "刷新工作区规则、技能或外部 MCP 状态失败，请重试。",
      importSkillFailed: "导入技能失败，请检查目录或压缩包内容后重试。",
      syncSkillFailed: "同步技能失败，请检查目录权限后重试。",
      uninstallSkillFailed: "卸载技能失败，请检查文件占用与权限后重试。",
      searchRemoteSkillsFailed: "搜索在线技能目录失败，请检查网络连接后重试。",
      installRemoteSkillFailed:
        "从远端安装技能失败，请检查仓库地址或网络后重试。",
      pickExecutableFailed: "无法打开系统文件选择框。",
      pickWorkspaceFailed: "无法打开系统目录选择框。",
      registerWorkspaceFailed: "无法添加所选工作区目录，请确认该目录可访问。",
      relocateWorkspaceFailed: "无法重新定位该工作区，请确认目标目录有效。",
      removeWorkspaceFailed: "无法移除工作区。",
      reorderWorkspacesFailed: "无法保存工作区顺序，请稍后重试。",
      createThreadFailed: "无法创建对话，请检查工作区与智能体配置。",
      forkThreadFailed: "分叉对话失败，请检查工作区与智能体状态后重试。",
      renameThreadFailed: "重命名对话失败，请重试。",
      pinThreadFailed: "更新对话置顶状态失败，请重试。",
      archiveThreadFailed: "归档对话失败，请先停止正在执行的回复后重试。",
      restoreThreadFailed: "恢复对话失败，请重试。",
      previewDeleteFailed: "无法获取删除影响信息，请重试。",
      deleteThreadFailed: "删除对话失败，请重试。",
      openDocsFailed: "无法在系统浏览器中打开官方文档。",
      openExternalUrlFailed: "无法在系统浏览器中打开该链接。",
      openExternalEditorFailed:
        "无法启动外部编辑器，请确认本机已安装兼容编辑器后重试。",
      streamSyncStalled: "实时更新滞后，未能追平最新状态，请重试。",
      withErrorId: "{{message}}\nPamu 错误编号：{{errorId}}",
      expandDetail: "查看详情",
      collapseDetail: "收起详情",
      copyDetail: "复制",
      copiedDetail: "已复制",
      settingsRecoveredPartial: "部分设置项已自动修复并备份原文件。",
      settingsRecoveredQuarantined: "设置文件损坏，已隔离原件并恢复默认设置。",
      backend: {
        cliVersionTimeout: "检测命令行版本超时，请检查该工具能否正常运行。",
        cliVersionFailedStatus: "检测命令行版本失败（{{status}}）。",
        cliVersionFailedDetail: "检测命令行版本失败：{{detail}}",
        cliLaunchFailed: "无法启动该命令行工具：{{detail}}",
        cliMissingNode: "未在 PATH 中找到 Node.js，请先安装 Node.js。",
        cliMissingStream: "无法读取命令行工具的输出。",
        cliSubprocessLimit: "同时运行的后台工具数量已达上限，请稍后再试。",
        elicitationYes: "是",
        elicitationNo: "否",
      },
      codes: zhErrorCodes,
    },
  },
  "en-US": {
    errors: {
      title: "Action could not be completed",
      notificationsRegion: "Notifications",
      dismiss: "Dismiss",
      exportThreadFailed:
        "Could not export this chat. Check write permissions and try again.",
      sendTurnFailed:
        "Could not send the message. Your draft has been kept so you can retry.",
      respondInteractionFailed:
        "Could not submit your response. Please try again.",
      interruptTurnFailed: "Could not stop the active reply.",
      cancelSubagentFailed: "Could not stop the subagent. Please try again.",
      loadSettingsFailed: "Could not read settings; using defaults for now.",
      saveSettingsFailed:
        "Could not save settings; check permissions on your data directory.",
      testProviderConnectionFailed:
        "Connection test request failed; check your credential vault and try again.",
      loadDraftFailed:
        "Could not load the saved draft for this chat from the local database.",
      saveDraftFailed: "Could not save your draft to the local database.",
      openLogDirFailed: "Could not open the local log directory.",
      revealPathFailed:
        "Could not reveal the target path in your system file manager.",
      gitWatchFailed:
        "Could not start the Git status file watcher; use manual refresh in the Changes pane.",
      windowControlFailed: "Could not complete the window action.",
      refreshExtensionsFailed:
        "Could not refresh workspace rules, skills, or external MCP status. Please retry.",
      importSkillFailed:
        "Could not import the skill. Check the selected folder or .zip archive and retry.",
      syncSkillFailed:
        "Could not sync this skill. Check folder permissions and retry.",
      uninstallSkillFailed:
        "Could not uninstall this skill. Close any apps using its files and retry.",
      searchRemoteSkillsFailed:
        "Could not search the online skills directory. Check your connection and retry.",
      installRemoteSkillFailed:
        "Could not install the skill from the remote repository. Check the URL or network and retry.",
      pickExecutableFailed: "Could not open the system file picker.",
      pickWorkspaceFailed: "Could not open the system folder picker.",
      registerWorkspaceFailed: "Could not add the selected workspace folder.",
      relocateWorkspaceFailed:
        "Could not relocate this workspace; check that the target folder exists.",
      removeWorkspaceFailed: "Could not remove this workspace.",
      reorderWorkspacesFailed: "Could not save workspace order.",
      createThreadFailed:
        "Could not create a chat; check the workspace and agent settings.",
      forkThreadFailed:
        "Could not fork this chat. Check workspace and agent status and try again.",
      renameThreadFailed: "Could not rename this chat. Please try again.",
      pinThreadFailed: "Could not update pin state. Please try again.",
      archiveThreadFailed:
        "Could not archive this chat. Stop any active reply and try again.",
      restoreThreadFailed: "Could not restore this chat. Please try again.",
      previewDeleteFailed:
        "Could not inspect deletion impact. Please try again.",
      deleteThreadFailed: "Could not delete this chat. Please try again.",
      openDocsFailed:
        "Could not open the official documentation link in your browser.",
      openExternalUrlFailed: "Could not open the link in your default browser.",
      openExternalEditorFailed:
        "Could not open the external editor. Check that a compatible editor is installed and try again.",
      streamSyncStalled: "Live updates fell behind newer events. Please retry.",
      withErrorId: "{{message}}\nPamu Error ID: {{errorId}}",
      expandDetail: "Show details",
      collapseDetail: "Hide details",
      copyDetail: "Copy",
      copiedDetail: "Copied",
      settingsRecoveredPartial:
        "Some invalid settings were repaired automatically; the original file was backed up.",
      settingsRecoveredQuarantined:
        "The settings file was corrupted, backed up, and reset to defaults.",
      backend: {
        cliVersionTimeout:
          "CLI version check timed out. Check that the tool runs properly.",
        cliVersionFailedStatus: "CLI version check failed ({{status}}).",
        cliVersionFailedDetail: "CLI version check failed: {{detail}}",
        cliLaunchFailed: "Could not launch the CLI tool: {{detail}}",
        cliMissingNode:
          "Could not find Node.js on PATH. Install Node.js first.",
        cliMissingStream: "Could not read output from the CLI tool.",
        cliSubprocessLimit:
          "Too many background tools are running at once. Try again shortly.",
        elicitationYes: "Yes",
        elicitationNo: "No",
      },
      codes: enErrorCodes,
    },
  },
});
