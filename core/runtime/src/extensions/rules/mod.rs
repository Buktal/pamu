//! Read-only project rule file discovery facade, bounded preview reading, and diagnostics.

mod discovery;
mod preview;

pub use discovery::{
    USER_GLOBAL_RULE_RELATIVE_PATHS, discover_project_rules, discover_project_rules_with_roots,
};
pub use preview::DiscoveredProjectRules;
