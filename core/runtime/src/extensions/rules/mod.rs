//! Read-only project rule file discovery facade, bounded preview reading, and diagnostics.

mod discovery;
mod path_resolution;
mod preview;

pub use discovery::{discover_project_rules, discover_project_rules_with_roots};
pub use path_resolution::{
    USER_GLOBAL_RULE_RELATIVE_PATHS, resolve_verified_user_rule_path_with_roots,
};
pub use preview::DiscoveredProjectRules;
