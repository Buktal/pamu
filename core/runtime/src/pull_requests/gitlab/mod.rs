//! GitLab CLI (`glab`) merge-request provider vertical module.

pub mod cli;
pub mod feedback;
pub mod mr_parse;
pub mod pipelines;
pub mod provider;

pub use cli::{
    GitLabHostTarget, GlabAuthAccount, GlabAuthStatus, GlabBinaryPolicy, GlabCliRunner,
    GlabCommandOutput, classify_glab_cli_failure, discover_glab_binary, encode_gitlab_project_path,
    parse_glab_auth_status_text, parse_glab_version_output, validate_gitlab_host,
    validate_gitlab_repository_key,
};
pub use provider::GitLabCliProvider;
