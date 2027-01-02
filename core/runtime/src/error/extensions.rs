//! Failure variants owned by workspace extension discovery, canonical `.agents/skills` management,
//! and the external MCP control plane.

use crate::host_contracts::CommandFailureCode;

/// Failure variants owned by workspace extension discovery, managed skill operations, and external MCP control plane.
#[derive(Debug, thiserror::Error)]
pub enum ExtensionsError {
    #[error("User external MCP configuration limit reached (max 64)")]
    ExternalMcpLimitReached,
    #[error("External MCP server not found: {0}")]
    NotFound(String),
    #[error("External MCP or extension configuration is invalid: {0}")]
    InvalidConfig(String),
    #[error("External MCP server is disabled; enable it before retrying")]
    Disabled,
    #[error("External MCP probe failed: {0}")]
    ProbeFailed(String),
    #[error("External MCP probe timed out")]
    ProbeTimeout,
    #[error("External MCP control plane is not ready")]
    NotReady,
    #[error("Skill not found in canonical .agents/skills root: {0}")]
    SkillNotFound(String),
    #[error("Skill package is invalid: {0}")]
    SkillPackageInvalid(String),
    #[error("Skill archive exceeds the 32 MiB limit")]
    SkillArchiveTooLarge,
    #[error("Skill unpacked contents exceed the 64 MiB limit")]
    SkillUnpackedTooLarge,
    #[error("Skill package exceeds the 500-file limit")]
    SkillTooManyFiles,
    #[error("Skill package exceeds the maximum directory depth of 8")]
    SkillDepthExceeded,
    #[error("Skill package contains an unsafe path or escaping symlink: {0}")]
    SkillUnsafePath(String),
    #[error("Failed to move skill to the operating system Trash: {0}")]
    SkillTrashFailed(String),
    #[error("Remote skills directory is unavailable or returned an invalid response: {0}")]
    SkillRegistryUnavailable(String),
    #[error("Remote skill repository, ref, or subpath is invalid: {0}")]
    SkillRemoteSourceInvalid(String),
    #[error("Remote skill request target or redirect was blocked by security policy: {0}")]
    SkillRemoteTargetBlocked(String),
    #[error("Failed to download remote skill archive: {0}")]
    SkillRemoteDownloadFailed(String),
}

impl ExtensionsError {
    /// Maps this extensions error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::ExternalMcpLimitReached => CommandFailureCode::ExternalMcpLimitReached,
            Self::NotFound(_) => CommandFailureCode::ExternalMcpNotFound,
            Self::InvalidConfig(_) => CommandFailureCode::ExternalMcpInvalidConfig,
            Self::Disabled => CommandFailureCode::ExternalMcpDisabled,
            Self::ProbeFailed(_) => CommandFailureCode::ExternalMcpProbeFailed,
            Self::ProbeTimeout => CommandFailureCode::ExternalMcpProbeTimeout,
            Self::NotReady => CommandFailureCode::WorkspaceExtensionNotReady,
            Self::SkillNotFound(_) => CommandFailureCode::SkillNotFound,
            Self::SkillPackageInvalid(_) => CommandFailureCode::SkillPackageInvalid,
            Self::SkillArchiveTooLarge => CommandFailureCode::SkillArchiveTooLarge,
            Self::SkillUnpackedTooLarge => CommandFailureCode::SkillUnpackedTooLarge,
            Self::SkillTooManyFiles => CommandFailureCode::SkillTooManyFiles,
            Self::SkillDepthExceeded => CommandFailureCode::SkillDepthExceeded,
            Self::SkillUnsafePath(_) => CommandFailureCode::SkillUnsafePath,
            Self::SkillTrashFailed(_) => CommandFailureCode::SkillTrashFailed,
            Self::SkillRegistryUnavailable(_) => CommandFailureCode::SkillRegistryUnavailable,
            Self::SkillRemoteSourceInvalid(_) => CommandFailureCode::SkillRemoteSourceInvalid,
            Self::SkillRemoteTargetBlocked(_) => CommandFailureCode::SkillRemoteTargetBlocked,
            Self::SkillRemoteDownloadFailed(_) => CommandFailureCode::SkillRemoteDownloadFailed,
        }
    }

    /// Returns a controlled static English summary dropping dynamic identifiers, paths, and raw stderr.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::ExternalMcpLimitReached => "External MCP configuration limit reached",
            Self::NotFound(_) => "External MCP server not found",
            Self::InvalidConfig(_) => "External MCP or extension configuration is invalid",
            Self::Disabled => "External MCP server is disabled",
            Self::ProbeFailed(_) => "External MCP probe failed",
            Self::ProbeTimeout => "External MCP probe timed out",
            Self::NotReady => "External MCP control plane is not ready",
            Self::SkillNotFound(_) => "Skill not found in canonical .agents/skills root",
            Self::SkillPackageInvalid(_) => "Skill package is invalid or missing a valid SKILL.md",
            Self::SkillArchiveTooLarge => "Skill archive exceeds the 32 MiB limit",
            Self::SkillUnpackedTooLarge => "Skill contents exceed the 64 MiB limit",
            Self::SkillTooManyFiles => "Skill package exceeds the 500-file limit",
            Self::SkillDepthExceeded => "Skill package exceeds the maximum directory depth of 8",
            Self::SkillUnsafePath(_) => "Skill package contains an unsafe path or escaping symlink",
            Self::SkillTrashFailed(_) => "Failed to move skill to the operating system Trash",
            Self::SkillRegistryUnavailable(_) => {
                "Remote skills directory is unavailable or returned an invalid response"
            }
            Self::SkillRemoteSourceInvalid(_) => {
                "Remote skill repository, ref, or subpath is invalid"
            }
            Self::SkillRemoteTargetBlocked(_) => {
                "Remote skill request target or redirect was blocked by security policy"
            }
            Self::SkillRemoteDownloadFailed(_) => "Failed to download remote skill archive",
        }
    }
}
