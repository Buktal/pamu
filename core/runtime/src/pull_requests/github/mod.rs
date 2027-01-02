//! GitHub CLI (`gh`) pull-request provider vertical module.

pub mod cli;
pub mod feedback;
pub mod pr_parse;
pub mod provider;

pub use cli::{
    GhAuthAccount, GhAuthStatus, GhBinaryPolicy, GhCliRunner, GhCommandOutput,
    classify_gh_cli_failure, discover_gh_binary, parse_gh_auth_status_json,
    parse_gh_auth_status_text, parse_gh_version_output,
};
pub use pr_parse::{parse_gh_pr_list_json, parse_gh_pr_view_json};
pub use provider::GitHubCliProvider;
