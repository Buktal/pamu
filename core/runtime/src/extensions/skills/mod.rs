//! Read-only skill discovery and bounded OOM-safe YAML frontmatter parsing.

mod discovery;
mod frontmatter;

pub use self::discovery::{
    DiscoveredSkills, USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS, append_provider_native_skills_bounded,
    discover_skills, resolve_verified_skill_path,
};
pub(crate) use self::frontmatter::parse_skill_frontmatter;
