//! Subsystem runtime error families and top-level `RuntimeError` aggregator.
//! Each subsystem error maps exhaustively to a stable `CommandFailureCode` and a controlled static
//! summary string so logs and IPC failure envelopes never leak dynamic paths or secrets.

mod storage;

pub use self::storage::StorageError;
use pamu_provider_api::ProviderError;

use crate::host_contracts::CommandFailureCode;
pub use crate::session_ops::SessionOpsError;

/// Failure variants owned by workspace file browsing, reference validation, preview, and editing.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceFileError {
    #[error("包含无效的工作区引用，请移除或恢复目标文件后重试")]
    InvalidReference,
    #[error("工作区路径越界或包含不允许访问的路径")]
    InvalidPath,
    #[error("搜索表达式无效或超出长度上限")]
    InvalidQuery,
    #[error("找不到指定的工作区文件或目录")]
    EntryNotFound,
    #[error("目标路径不是目录")]
    PathNotDirectory,
    #[error("目标路径不是文件")]
    PathNotFile,
    #[error("无法读取指定的工作区文件或目录")]
    EntryUnreadable,
}

impl WorkspaceFileError {
    /// Maps this workspace file error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::InvalidReference => CommandFailureCode::InvalidWorkspaceReference,
            Self::InvalidPath => CommandFailureCode::InvalidWorkspacePath,
            Self::InvalidQuery => CommandFailureCode::HostCommandFailed,
            Self::EntryNotFound => CommandFailureCode::WorkspaceEntryNotFound,
            Self::PathNotDirectory => CommandFailureCode::WorkspacePathNotDirectory,
            Self::PathNotFile => CommandFailureCode::WorkspacePathNotFile,
            Self::EntryUnreadable => CommandFailureCode::WorkspaceEntryUnreadable,
        }
    }

    /// Returns a controlled static summary safe for diagnostics and IPC fallback display.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::InvalidReference => "工作区引用无效",
            Self::InvalidPath => "工作区路径无效或越界",
            Self::InvalidQuery => "搜索表达式无效或超出长度上限",
            Self::EntryNotFound => "工作区文件或目录不存在",
            Self::PathNotDirectory => "目标路径不是目录",
            Self::PathNotFile => "目标路径不是文件",
            Self::EntryUnreadable => "无法读取工作区文件或目录",
        }
    }
}

/// Failure variants owned by local Git inspection, staging, commit, and branch mutations.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("当前工作区有正在执行的 Agent 写入轮次，请等待完成或停止后再执行 Git 写操作")]
    WriteLeaseBusy,
    #[error("当前环境未检测到可用的本机 git CLI")]
    Unavailable,
    #[error("当前工作区不在 Git 仓库内")]
    NotRepository,
    #[error("包含无效或越界的 Git 文件路径：{0}")]
    InvalidPath(String),
    #[error("提交说明不能为空")]
    EmptyCommitMessage,
    #[error("Git 索引正被其他进程占用（index.lock），请稍后重试")]
    IndexLocked,
    #[error("Git 操作失败：{0}")]
    CommandFailed(String),
    #[error("No Git remote is configured for this repository")]
    NoRemote,
    #[error("Cannot push from a detached HEAD state")]
    DetachedHead,
    #[error("Explicit confirmation is required before pushing to the default branch")]
    PushDefaultBranchConfirmationRequired,
    #[error("Git remote authentication failed")]
    PushAuthFailed,
    #[error("Permission denied while pushing to the Git remote")]
    PushPermissionDenied,
    #[error("Remote rejected push because the branch is behind (non-fast-forward)")]
    PushNonFastForward,
    #[error("Remote rejected the Git push")]
    PushRemoteRejected,
    #[error("Git push timed out")]
    PushTimeout,
    #[error("Git push was cancelled")]
    PushCancelled,
    #[error("Git push failed: {0}")]
    PushFailed(String),
}

impl GitError {
    /// Maps this Git error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::WriteLeaseBusy => CommandFailureCode::GitWriteLeaseBusy,
            Self::Unavailable => CommandFailureCode::GitUnavailable,
            Self::NotRepository => CommandFailureCode::GitNotRepository,
            Self::InvalidPath(_) => CommandFailureCode::GitInvalidPath,
            Self::EmptyCommitMessage => CommandFailureCode::GitEmptyCommitMessage,
            Self::IndexLocked => CommandFailureCode::GitIndexLocked,
            Self::CommandFailed(_) => CommandFailureCode::GitCommandFailed,
            Self::NoRemote => CommandFailureCode::GitPushNoRemote,
            Self::DetachedHead => CommandFailureCode::GitPushDetachedHead,
            Self::PushDefaultBranchConfirmationRequired => {
                CommandFailureCode::GitPushDefaultBranchConfirmationRequired
            }
            Self::PushAuthFailed => CommandFailureCode::GitPushAuthFailed,
            Self::PushPermissionDenied => CommandFailureCode::GitPushPermissionDenied,
            Self::PushNonFastForward => CommandFailureCode::GitPushNonFastForward,
            Self::PushRemoteRejected => CommandFailureCode::GitPushRemoteRejected,
            Self::PushTimeout => CommandFailureCode::GitPushTimeout,
            Self::PushCancelled => CommandFailureCode::GitPushCancelled,
            Self::PushFailed(_) => CommandFailureCode::GitPushFailed,
        }
    }

    /// Returns a controlled static summary dropping dynamic paths and subprocess output.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::WriteLeaseBusy => "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作",
            Self::Unavailable => "本机 git CLI 不可用",
            Self::NotRepository => "当前工作区不在 Git 仓库内",
            Self::InvalidPath(_) => "包含无效或越界的 Git 文件路径",
            Self::EmptyCommitMessage => "提交说明不能为空",
            Self::IndexLocked => "Git 索引被占用（index.lock）",
            Self::CommandFailed(_) => "Git 操作失败",
            Self::NoRemote => "No Git remote is configured for this repository",
            Self::DetachedHead => "Cannot push from a detached HEAD state",
            Self::PushDefaultBranchConfirmationRequired => {
                "Explicit confirmation is required before pushing to the default branch"
            }
            Self::PushAuthFailed => "Git remote authentication failed",
            Self::PushPermissionDenied => "Permission denied while pushing to the Git remote",
            Self::PushNonFastForward => "Remote rejected push because the branch is behind",
            Self::PushRemoteRejected => "Remote rejected the Git push",
            Self::PushTimeout => "Git push timed out",
            Self::PushCancelled => "Git push was cancelled",
            Self::PushFailed(_) => "Git push failed",
        }
    }
}

/// Failure variants owned by the integrated PTY terminal manager and session lifecycle.
#[derive(Debug, thiserror::Error)]
pub enum TerminalError {
    #[error("终端会话不存在")]
    NotFound,
    #[error("终端会话当前未在运行")]
    NotRunning,
    #[error(
        "当前执行根目录活跃终端数量已达上限（最多 {} 个）",
        crate::MAX_TERMINALS_PER_EXECUTION_ROOT
    )]
    ExecutionRootLimitReached,
    #[error(
        "全局活跃终端数量已达上限（最多 {} 个）",
        crate::MAX_ACTIVE_TERMINALS_GLOBAL
    )]
    GlobalLimitReached,
    #[error("单次终端输入不能超过 64 KiB")]
    WriteTooLarge,
    #[error("终端行列尺寸无效")]
    InvalidSize,
    #[error("终端 Shell 配置无效：{0}")]
    InvalidShell(String),
    #[error("无法启动终端进程：{0}")]
    SpawnFailed(String),
}

impl TerminalError {
    /// Maps this terminal error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::TerminalNotFound,
            Self::NotRunning => CommandFailureCode::TerminalNotRunning,
            Self::ExecutionRootLimitReached => {
                CommandFailureCode::TerminalExecutionRootLimitReached
            }
            Self::GlobalLimitReached => CommandFailureCode::TerminalGlobalLimitReached,
            Self::WriteTooLarge => CommandFailureCode::TerminalWriteTooLarge,
            Self::InvalidSize => CommandFailureCode::TerminalInvalidSize,
            Self::InvalidShell(_) => CommandFailureCode::TerminalInvalidShell,
            Self::SpawnFailed(_) => CommandFailureCode::TerminalSpawnFailed,
        }
    }

    /// Returns a controlled static summary dropping shell paths and OS spawn diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "终端会话不存在",
            Self::NotRunning => "终端会话当前未在运行",
            Self::ExecutionRootLimitReached => "当前执行根目录活跃终端数量已达上限",
            Self::GlobalLimitReached => "全局活跃终端数量已达上限",
            Self::WriteTooLarge => "单次终端输入超过 64 KiB 上限",
            Self::InvalidSize => "终端行列尺寸无效",
            Self::InvalidShell(_) => "终端 Shell 配置无效",
            Self::SpawnFailed(_) => "无法启动终端进程",
        }
    }
}

/// Failure variants owned by turn attachment staging, claiming, and preview lookup.
#[derive(Debug, thiserror::Error)]
pub enum AttachmentError {
    #[error("单次提交最多可附带 8 个附件")]
    CountLimitExceeded,
    #[error("单次提交附件合计体积不能超过 50 MiB")]
    SizeLimitExceeded,
    #[error("待发送附件不存在或已过期，请重新添加")]
    NotFound,
    #[error("已取消附件接入")]
    Cancelled,
    #[error("附件无效：{0}")]
    Invalid(String),
}

impl AttachmentError {
    /// Maps this attachment error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::CountLimitExceeded => CommandFailureCode::AttachmentCountLimitExceeded,
            Self::SizeLimitExceeded => CommandFailureCode::AttachmentSizeLimitExceeded,
            Self::NotFound => CommandFailureCode::AttachmentNotFound,
            Self::Cancelled => CommandFailureCode::AttachmentCancelled,
            Self::Invalid(_) => CommandFailureCode::AttachmentInvalid,
        }
    }

    /// Returns a controlled static summary dropping local filenames and OS error text.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::CountLimitExceeded => "单次提交最多可附带 8 个附件",
            Self::SizeLimitExceeded => "单次提交附件合计体积超过 50 MiB 上限",
            Self::NotFound => "待发送附件不存在或已过期",
            Self::Cancelled => "已取消附件接入",
            Self::Invalid(_) => "附件无效或无法读取",
        }
    }
}

/// Failure variants owned by runtime core orchestration: providers, workspaces, threads, turns, and interactions.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeCoreError {
    #[error("Provider 未接入：{0}")]
    UnknownProvider(String),
    #[error("找不到指定的 Provider 实例：{0}")]
    ProviderInstanceNotFound(String),
    #[error("该会话绑定的 Provider 实例（{0}）已被删除，历史记录仍可只读查看，但无法继续发送消息")]
    ProviderInstanceDeleted(String),
    #[error("Provider 实例（{0}）当前已禁用，请先在设置中启用后再发送消息")]
    ProviderInstanceDisabled(String),
    #[error("Provider 实例配置无效：{0}")]
    ProviderInstanceInvalid(String),
    #[error("Provider 认证失败：{0}")]
    ProviderAuthFailed(String),
    #[error("会话不存在")]
    ThreadNotFound,
    #[error("会话已有正在执行的轮次")]
    TurnInProgress,
    #[error("轮次已经结束或不存在")]
    TurnNotActive,
    #[error("该子 Agent 已结束或不存在")]
    SubagentNotActive,
    #[error("当前 Provider 或该子 Agent 暂不支持单独停止")]
    SubagentCancelUnsupported,
    #[error("轮次不存在")]
    TurnNotFound,
    #[error("轮次项不存在或不包含按需详情")]
    TurnItemNotFound,
    #[error("交互请求已经关闭或不存在")]
    RequestClosed,
    #[error("回复与交互请求不匹配")]
    InvalidReply,
    #[error("请输入消息")]
    EmptyMessage,
    #[error("会话标题不能为空")]
    EmptyThreadTitle,
    #[error("会话标题不能超过 120 个字符")]
    ThreadTitleTooLong,
    #[error("已归档会话无法置顶")]
    ArchivedThreadCannotPin,
    #[error("会话有正在执行的轮次或待处理交互，请先停止后再归档")]
    ActiveTurnCannotArchive,
    #[error("已归档会话为只读状态，请先恢复后再发送消息")]
    ArchivedThreadReadOnly,
    #[error("命令 ID 已用于其他消息")]
    CommandConflict,
    #[error("请选择有效的工作目录")]
    WorkspaceNotFound,
    #[error("该工作区仍有会话，无法直接移除")]
    WorkspaceHasThreads,
    #[error("已登记的工作区数量达到上限")]
    WorkspaceLimitReached,
    #[error("执行根目录无效或不属于当前工作区")]
    InvalidExecutionRoot,
    #[error("该 Worktree 执行根目录在磁盘上已不可用")]
    WorktreeRootUnavailable,
    #[error("请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址")]
    InvalidServerUrl,
    #[error("路径无法用 UTF-8 表示")]
    InvalidPath,
    #[error("收到的原生会话与当前会话绑定不一致")]
    UnexpectedSession,
    #[error("Provider 连接当前无法接收命令")]
    ConnectionUnavailable,
    #[error("Pamu 正在退出")]
    ShuttingDown,
}

impl RuntimeCoreError {
    /// Maps this runtime core error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::UnknownProvider(_) => CommandFailureCode::UnknownProvider,
            Self::ProviderInstanceNotFound(_) => CommandFailureCode::ProviderInstanceNotFound,
            Self::ProviderInstanceDeleted(_) => CommandFailureCode::ProviderInstanceDeleted,
            Self::ProviderInstanceDisabled(_) => CommandFailureCode::ProviderInstanceDisabled,
            Self::ProviderInstanceInvalid(_) => CommandFailureCode::ProviderInstanceInvalid,
            Self::ProviderAuthFailed(_) => CommandFailureCode::ProviderAuthFailed,
            Self::ThreadNotFound => CommandFailureCode::ThreadNotFound,
            Self::TurnInProgress => CommandFailureCode::TurnInProgress,
            Self::TurnNotActive => CommandFailureCode::TurnNotActive,
            Self::SubagentNotActive => CommandFailureCode::SubagentNotActive,
            Self::SubagentCancelUnsupported => CommandFailureCode::SubagentCancelUnsupported,
            Self::TurnNotFound => CommandFailureCode::TurnNotFound,
            Self::TurnItemNotFound => CommandFailureCode::TurnItemNotFound,
            Self::RequestClosed => CommandFailureCode::RequestClosed,
            Self::InvalidReply => CommandFailureCode::InvalidReply,
            Self::EmptyMessage => CommandFailureCode::EmptyMessage,
            Self::EmptyThreadTitle => CommandFailureCode::EmptyThreadTitle,
            Self::ThreadTitleTooLong => CommandFailureCode::ThreadTitleTooLong,
            Self::ArchivedThreadCannotPin => CommandFailureCode::ArchivedThreadCannotPin,
            Self::ActiveTurnCannotArchive => CommandFailureCode::ActiveTurnCannotArchive,
            Self::ArchivedThreadReadOnly => CommandFailureCode::ArchivedThreadReadOnly,
            Self::CommandConflict => CommandFailureCode::CommandConflict,
            Self::WorkspaceNotFound => CommandFailureCode::WorkspaceNotFound,
            Self::WorkspaceHasThreads => CommandFailureCode::WorkspaceHasThreads,
            Self::WorkspaceLimitReached => CommandFailureCode::WorkspaceLimitReached,
            Self::InvalidExecutionRoot => CommandFailureCode::InvalidExecutionRoot,
            Self::WorktreeRootUnavailable => CommandFailureCode::WorktreeRootUnavailable,
            Self::InvalidServerUrl => CommandFailureCode::InvalidServerUrl,
            Self::InvalidPath => CommandFailureCode::InvalidPath,
            Self::UnexpectedSession => CommandFailureCode::UnexpectedSession,
            Self::ConnectionUnavailable => CommandFailureCode::ConnectionUnavailable,
            Self::ShuttingDown => CommandFailureCode::ShuttingDown,
        }
    }

    /// Returns a controlled static summary dropping dynamic identifiers and paths.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::UnknownProvider(_) => "Provider 未接入",
            Self::ProviderInstanceNotFound(_) => "找不到指定的 Provider 实例",
            Self::ProviderInstanceDeleted(_) => {
                "该会话绑定的 Provider 实例已被删除，当前仅支持只读回看"
            }
            Self::ProviderInstanceDisabled(_) => "该会话绑定的 Provider 实例已禁用",
            Self::ProviderInstanceInvalid(_) => "Provider 实例配置无效",
            Self::ProviderAuthFailed(_) => "Provider 认证失败",
            Self::ThreadNotFound => "会话不存在",
            Self::TurnInProgress => "会话已有正在执行的轮次",
            Self::TurnNotActive => "轮次已经结束或不存在",
            Self::SubagentNotActive => "该子 Agent 已结束或不存在",
            Self::SubagentCancelUnsupported => "当前 Provider 或该子 Agent 暂不支持单独停止",
            Self::TurnNotFound => "轮次不存在",
            Self::TurnItemNotFound => "轮次项不存在或不包含按需详情",
            Self::RequestClosed => "交互请求已经关闭或不存在",
            Self::InvalidReply => "回复与交互请求不匹配",
            Self::EmptyMessage => "请输入消息",
            Self::EmptyThreadTitle => "会话标题不能为空",
            Self::ThreadTitleTooLong => "会话标题不能超过 120 个字符",
            Self::ArchivedThreadCannotPin => "已归档会话无法置顶",
            Self::ActiveTurnCannotArchive => "会话有正在执行的轮次或待处理交互，请先停止后再归档",
            Self::ArchivedThreadReadOnly => "已归档会话为只读状态，请先恢复后再发送消息",
            Self::CommandConflict => "命令 ID 已用于其他消息",
            Self::WorkspaceNotFound => "请选择有效的工作目录",
            Self::WorkspaceHasThreads => "该工作区仍有会话，无法直接移除",
            Self::WorkspaceLimitReached => "已登记的工作区数量达到上限",
            Self::InvalidExecutionRoot => "执行根目录无效或不属于当前工作区",
            Self::WorktreeRootUnavailable => "该 Worktree 执行根目录在磁盘上已不可用",
            Self::InvalidServerUrl => "请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址",
            Self::InvalidPath => "路径无法用 UTF-8 表示",
            Self::UnexpectedSession => "收到的原生会话与当前会话绑定不一致",
            Self::ConnectionUnavailable => "Provider 连接当前无法接收命令",
            Self::ShuttingDown => "Pamu 正在退出",
        }
    }

    /// Maps a typed `ProviderError` exhaustively into its corresponding `RuntimeCoreError`.
    pub fn from_provider_error(error: ProviderError) -> Self {
        match error {
            ProviderError::UnsupportedServerUrl | ProviderError::InvalidServerUrl(_) => {
                Self::InvalidServerUrl
            }
            ProviderError::InvalidConfig(msg)
            | ProviderError::ExecutableNotFound(msg)
            | ProviderError::ConnectionFailed(msg)
            | ProviderError::Protocol(msg) => Self::ProviderInstanceInvalid(msg),
            ProviderError::AuthFailed(msg) | ProviderError::UnsupportedAuthMethod(msg) => {
                Self::ProviderAuthFailed(msg)
            }
        }
    }
}

/// Failure variants owned by managed Git worktree lifecycle, removal gates, and recovery.
#[derive(Debug, thiserror::Error)]
pub enum WorktreeError {
    #[error("目标路径不是当前工作区的受管 Worktree")]
    NotManaged,
    #[error("所选起点分支或提交无效，无法创建 Worktree")]
    InvalidStartRef,
    #[error("所选起点提交中不存在当前工作区对应的子目录")]
    StartRefMissingSubdir,
    #[error("自定义分支名不符合 Git 命名规则")]
    InvalidBranchName,
    #[error("目标分支名已存在或与现有分支命名空间冲突")]
    BranchAlreadyExists,
    #[error("该线程记录的本地分支已不存在，无法重建 Worktree")]
    BranchNotFound,
    #[error("该本地分支已在其他 Worktree 中检出，无法重复检出")]
    BranchInUse,
    #[error(
        "创建受管 Worktree 超时（超过 {} 秒），已终止并回滚",
        crate::WORKTREE_CREATE_TIMEOUT_SECS
    )]
    CreateTimeout,
    #[error("已取消创建受管 Worktree")]
    CreateCancelled,
    #[error("该受管 Worktree 正在移除中，暂不可发起新操作")]
    Removing,
    #[error("该受管 Worktree 正被活跃轮次或终端占用，无法移除")]
    Busy,
    #[error("该受管 Worktree 存在未提交或未跟踪改动，需要强制确认后移除")]
    Dirty,
    #[error("该受管 Worktree 处于锁定状态，需要强制确认后移除")]
    Locked,
    #[error("该受管 Worktree 包含已初始化子模块，需要强制确认后移除")]
    HasSubmodules,
    #[error("移除受管 Worktree 失败：{0}")]
    RemovalFailed(String),
}

impl WorktreeError {
    /// Maps this managed worktree error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotManaged => CommandFailureCode::WorktreeNotManaged,
            Self::InvalidStartRef => CommandFailureCode::WorktreeInvalidStartRef,
            Self::StartRefMissingSubdir => CommandFailureCode::WorktreeStartRefMissingSubdir,
            Self::InvalidBranchName => CommandFailureCode::WorktreeInvalidBranchName,
            Self::BranchAlreadyExists => CommandFailureCode::WorktreeBranchAlreadyExists,
            Self::BranchNotFound => CommandFailureCode::WorktreeBranchNotFound,
            Self::BranchInUse => CommandFailureCode::WorktreeBranchInUse,
            Self::CreateTimeout => CommandFailureCode::WorktreeCreateTimeout,
            Self::CreateCancelled => CommandFailureCode::WorktreeCreateCancelled,
            Self::Removing => CommandFailureCode::WorktreeRemoving,
            Self::Busy => CommandFailureCode::WorktreeBusy,
            Self::Dirty => CommandFailureCode::WorktreeDirty,
            Self::Locked => CommandFailureCode::WorktreeLocked,
            Self::HasSubmodules => CommandFailureCode::WorktreeHasSubmodules,
            Self::RemovalFailed(_) => CommandFailureCode::WorktreeRemovalFailed,
        }
    }

    /// Returns a controlled static summary dropping dynamic paths and OS error strings.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotManaged => "目标路径不是当前工作区的受管 Worktree",
            Self::InvalidStartRef => "所选起点分支或提交无效",
            Self::StartRefMissingSubdir => "所选起点提交中不存在当前工作区对应的子目录",
            Self::InvalidBranchName => "自定义分支名不符合 Git 命名规则",
            Self::BranchAlreadyExists => "目标分支名已存在或与现有分支命名空间冲突",
            Self::BranchNotFound => "该线程记录的本地分支已不存在，无法重建 Worktree",
            Self::BranchInUse => "该本地分支已在其他 Worktree 中检出",
            Self::CreateTimeout => "创建受管 Worktree 超时，已终止并回滚",
            Self::CreateCancelled => "已取消创建受管 Worktree",
            Self::Removing => "该受管 Worktree 正在移除中",
            Self::Busy => "该受管 Worktree 正被占用，无法移除",
            Self::Dirty => "该受管 Worktree 存在未提交改动",
            Self::Locked => "该受管 Worktree 处于锁定状态",
            Self::HasSubmodules => "该受管 Worktree 包含已初始化子模块",
            Self::RemovalFailed(_) => "移除受管 Worktree 失败，请关闭占用后重试",
        }
    }
}

/// Failure variants owned by workspace checkpoint inspection, restore preview, and transactional restore.
#[derive(Debug, thiserror::Error)]
pub enum CheckpointError {
    #[error("找不到对应的工作区检查点记录")]
    NotFound,
    #[error("该轮次的工作区检查点当前不可用或已被清理")]
    Unavailable,
    #[error("请至少选择一个文件后再执行恢复")]
    SelectionEmpty,
    #[error("所选文件包含外部修改，需要显式确认覆盖")]
    ConflictConfirmationRequired,
    #[error("当前线程或执行根目录存在互斥活动，暂不可执行检查点恢复")]
    RestoreBlocked,
    #[error("工作区检查点恢复失败：{0}")]
    RestoreFailed(String),
    #[error("工作区检查点操作超时：{0}")]
    Timeout(String),
}

impl CheckpointError {
    /// Maps this checkpoint error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::CheckpointNotFound,
            Self::Unavailable => CommandFailureCode::CheckpointUnavailable,
            Self::SelectionEmpty => CommandFailureCode::CheckpointSelectionEmpty,
            Self::ConflictConfirmationRequired => {
                CommandFailureCode::CheckpointConflictConfirmationRequired
            }
            Self::RestoreBlocked => CommandFailureCode::CheckpointRestoreBlocked,
            Self::RestoreFailed(_) | Self::Timeout(_) => {
                CommandFailureCode::CheckpointRestoreFailed
            }
        }
    }

    /// Returns a controlled static summary dropping dynamic paths and subprocess diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "找不到对应的工作区检查点记录",
            Self::Unavailable => "该轮次的工作区检查点不可用",
            Self::SelectionEmpty => "未选择任何需要恢复的文件",
            Self::ConflictConfirmationRequired => "所选文件包含外部修改，需要显式确认覆盖",
            Self::RestoreBlocked => "当前执行根目录忙碌或受阻，暂不可恢复检查点",
            Self::RestoreFailed(_) => "工作区检查点恢复失败",
            Self::Timeout(_) => "工作区检查点操作超时",
        }
    }
}

/// Failure variants owned by pull request delivery, review/check queries, and thread linking.
#[derive(Debug, thiserror::Error)]
pub enum PullRequestError {
    #[error("Pull request integration is not supported for this remote host")]
    UnsupportedHost,
    #[error("GitHub CLI (gh) is not installed on this machine")]
    GhNotInstalled,
    #[error("GitHub CLI (gh) is not authenticated for this host")]
    GhUnauthenticated,
    #[error("GitHub CLI (gh) lacks permission for this pull request operation")]
    PermissionDenied,
    #[error("Branch must be pushed to a remote before creating a pull request")]
    BranchNotPushed,
    #[error("Pull request head branch cannot match the target base branch")]
    HeadEqualsBase,
    #[error("Pull request title cannot be empty")]
    EmptyTitle,
    #[error("Pull request provider command timed out: {0}")]
    Timeout(String),
    #[error("Pull request provider command failed: {0}")]
    CommandFailed(String),
}

impl PullRequestError {
    /// Maps this pull request error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::UnsupportedHost => CommandFailureCode::PullRequestUnsupportedHost,
            Self::GhNotInstalled => CommandFailureCode::PullRequestGhNotInstalled,
            Self::GhUnauthenticated => CommandFailureCode::PullRequestGhUnauthenticated,
            Self::PermissionDenied => CommandFailureCode::PullRequestPermissionDenied,
            Self::BranchNotPushed => CommandFailureCode::PullRequestBranchNotPushed,
            Self::HeadEqualsBase => CommandFailureCode::PullRequestHeadEqualsBase,
            Self::EmptyTitle => CommandFailureCode::PullRequestEmptyTitle,
            Self::Timeout(_) => CommandFailureCode::PullRequestTimeout,
            Self::CommandFailed(_) => CommandFailureCode::PullRequestCommandFailed,
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths and subprocess diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::UnsupportedHost => "Pull request integration is not supported for this host",
            Self::GhNotInstalled => "GitHub CLI (gh) is not installed",
            Self::GhUnauthenticated => "GitHub CLI (gh) is not authenticated for this host",
            Self::PermissionDenied => "GitHub CLI (gh) lacks permission for this operation",
            Self::BranchNotPushed => "Branch must be pushed before creating a pull request",
            Self::HeadEqualsBase => "Pull request head branch cannot match base branch",
            Self::EmptyTitle => "Pull request title cannot be empty",
            Self::Timeout(_) => "Pull request command timed out",
            Self::CommandFailed(_) => "Pull request command failed",
        }
    }
}

/// Failure variants owned by workspace extension discovery, trust grants, and external MCP control plane.
#[derive(Debug, thiserror::Error)]
pub enum ExtensionsError {
    #[error("用户级外部 MCP 配置数量已达上限（最多 64 个）")]
    ExternalMcpLimitReached,
    #[error("找不到指定的外部 MCP 服务：{0}")]
    NotFound(String),
    #[error("外部 MCP 或扩展配置无效：{0}")]
    InvalidConfig(String),
    #[error("该工作区扩展尚未授权，无法连接或探活")]
    Untrusted,
    #[error("该外部 MCP 服务当前已禁用，请先启用后再试")]
    Disabled,
    #[error("外部 MCP 探活失败：{0}")]
    ProbeFailed(String),
    #[error("外部 MCP 探活超时")]
    ProbeTimeout,
    #[error("当前工作区扩展授权记录已达上限（最多 256 条）")]
    TrustLimitReached,
    #[error("工作区扩展授权存储校验失败，已按 Fail-Closed 拒绝放行")]
    TrustStoreCorrupt,
    #[error("外部 MCP 控制面尚未就绪")]
    NotReady,
}

impl ExtensionsError {
    /// Maps this extensions error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::ExternalMcpLimitReached => CommandFailureCode::ExternalMcpLimitReached,
            Self::NotFound(_) => CommandFailureCode::ExternalMcpNotFound,
            Self::InvalidConfig(_) => CommandFailureCode::ExternalMcpInvalidConfig,
            Self::Untrusted => CommandFailureCode::ExternalMcpUntrusted,
            Self::Disabled => CommandFailureCode::ExternalMcpDisabled,
            Self::ProbeFailed(_) => CommandFailureCode::ExternalMcpProbeFailed,
            Self::ProbeTimeout => CommandFailureCode::ExternalMcpProbeTimeout,
            Self::TrustLimitReached => CommandFailureCode::WorkspaceExtensionTrustLimitReached,
            Self::TrustStoreCorrupt => CommandFailureCode::WorkspaceExtensionTrustCorrupt,
            Self::NotReady => CommandFailureCode::WorkspaceExtensionNotReady,
        }
    }

    /// Returns a controlled static summary dropping dynamic identifiers, paths, and raw stderr.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::ExternalMcpLimitReached => "用户级外部 MCP 配置数量已达上限",
            Self::NotFound(_) => "找不到指定的外部 MCP 服务",
            Self::InvalidConfig(_) => "外部 MCP 或扩展配置无效",
            Self::Untrusted => "该工作区扩展尚未授权",
            Self::Disabled => "该外部 MCP 服务当前已禁用",
            Self::ProbeFailed(_) => "外部 MCP 探活失败",
            Self::ProbeTimeout => "外部 MCP 探活超时",
            Self::TrustLimitReached => "当前工作区扩展授权记录已达上限",
            Self::TrustStoreCorrupt => "工作区扩展授权存储校验失败，已拒绝放行",
            Self::NotReady => "外部 MCP 控制面尚未就绪",
        }
    }
}

/// Top-level runtime error aggregating every subsystem error family exposed by `AgentRuntime`.
/// Delegates stable `CommandFailureCode` classification and controlled summaries to each subsystem.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    WorkspaceFile(#[from] WorkspaceFileError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    PullRequest(#[from] PullRequestError),
    #[error(transparent)]
    Worktree(#[from] WorktreeError),
    #[error(transparent)]
    Checkpoint(#[from] CheckpointError),
    #[error(transparent)]
    Terminal(#[from] TerminalError),
    #[error(transparent)]
    Attachment(#[from] AttachmentError),
    #[error(transparent)]
    SessionOps(#[from] SessionOpsError),
    #[error(transparent)]
    Extensions(#[from] ExtensionsError),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Core(#[from] RuntimeCoreError),
}

impl From<std::io::Error> for RuntimeError {
    /// Converts a low-level I/O error into `StorageError::Io`.
    fn from(error: std::io::Error) -> Self {
        Self::Storage(StorageError::Io(error))
    }
}

impl From<rusqlite::Error> for RuntimeError {
    /// Converts a SQLite driver error into `StorageError::Database`.
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(StorageError::Database(error))
    }
}

impl RuntimeError {
    /// Returns the stable machine-readable `CommandFailureCode` for this failure.
    pub fn code(&self) -> CommandFailureCode {
        match self {
            Self::WorkspaceFile(error) => error.code(),
            Self::Git(error) => error.code(),
            Self::PullRequest(error) => error.code(),
            Self::Worktree(error) => error.code(),
            Self::Checkpoint(error) => error.code(),
            Self::Terminal(error) => error.code(),
            Self::Attachment(error) => error.code(),
            Self::SessionOps(error) => error.code(),
            Self::Extensions(error) => error.code(),
            Self::Storage(error) => error.code(),
            Self::Core(error) => error.code(),
        }
    }

    /// Returns the controlled static summary for diagnostics and IPC fallback messages,
    /// dropping all dynamic paths, identifiers, and subprocess payloads.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::WorkspaceFile(error) => error.summary(),
            Self::Git(error) => error.summary(),
            Self::PullRequest(error) => error.summary(),
            Self::Worktree(error) => error.summary(),
            Self::Checkpoint(error) => error.summary(),
            Self::Terminal(error) => error.summary(),
            Self::Attachment(error) => error.summary(),
            Self::SessionOps(error) => error.summary(),
            Self::Extensions(error) => error.summary(),
            Self::Storage(error) => error.summary(),
            Self::Core(error) => error.summary(),
        }
    }
}
