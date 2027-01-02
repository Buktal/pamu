//! Skill discovery, bounded OOM-safe YAML frontmatter parsing, canonical `.agents/skills` local
//! import, cross-CLI sync, content-hash ownership guard, and OS Trash uninstall.

mod discovery;
mod frontmatter;
mod hash;
mod import;
mod manage;
mod manifest;
mod path_resolution;
pub mod remote;
mod roots;
mod sync;

#[cfg(test)]
mod tests;

/// Maximum byte size permitted for an imported `.zip` skill archive (32 MiB).
pub const MAX_SKILL_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;

/// Maximum unpacked or copied byte size permitted for one imported skill directory (64 MiB).
pub const MAX_SKILL_UNPACKED_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum number of files permitted inside one imported skill package.
pub const MAX_SKILL_FILES: usize = 500;

/// Maximum directory nesting depth relative to a skill root directory.
pub const MAX_SKILL_DIRECTORY_DEPTH: usize = 8;

/// Maximum persisted ownership records retained in `managed-skills.json`.
pub const MAX_MANAGED_SKILL_RECORDS: usize = 512;

pub use self::discovery::{
    DiscoveredSkills, append_provider_native_skills_bounded, discover_skills,
    discover_skills_with_roots, discover_skills_with_roots_and_manifest,
};
pub(crate) use self::frontmatter::parse_skill_frontmatter;
pub use self::hash::hash_skill_directory;
pub use self::manage::{
    import_local_skill_for_platform, import_local_skill_with_roots,
    sync_canonical_skill_for_platform, sync_canonical_skill_with_roots,
    uninstall_canonical_skill_for_platform, uninstall_canonical_skill_with_roots,
};
pub use self::path_resolution::{
    resolve_verified_skill_path, resolve_verified_skill_path_with_roots,
};
pub use self::remote::{
    DEFAULT_SKILLS_REGISTRY_URL, ParsedRemoteSkillSource, RedirectScope, RemoteHttpTransport,
    RemoteSkillHost, ReqwestRemoteTransport, SKILLS_REGISTRY_MAX_RESPONSE_BYTES,
    SKILLS_REGISTRY_MAX_RESULTS, SKILLS_REGISTRY_SEARCH_TIMEOUT_MS, SKILLS_REGISTRY_URL_ENV_VAR,
    SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS, SKILLS_REMOTE_MAX_REDIRECTS,
    install_remote_skill_for_platform_and_transport, install_remote_skill_with_roots,
    is_ssrf_blocked_ip, parse_remote_skill_source, search_remote_skills,
    search_remote_skills_with_transport,
};
pub use self::roots::USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS;
pub use self::sync::{CLI_SKILL_SYNC_MATRIX, CliSkillSyncSpec, HostPlatform, SkillSyncStrategy};
