//! Read-only skill discovery and bounded OOM-safe YAML frontmatter parsing.

mod discovery;
mod frontmatter;
mod path_resolution;
mod roots;

pub use self::discovery::{
    DiscoveredSkills, append_provider_native_skills_bounded, discover_skills,
    discover_skills_with_roots,
};
pub(crate) use self::frontmatter::parse_skill_frontmatter;
pub use self::path_resolution::{
    resolve_verified_skill_path, resolve_verified_skill_path_with_roots,
};
pub use self::roots::USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS;
