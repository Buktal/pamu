//! Remote skill installation facade: bounded `skills.sh` directory search and SSRF-hardened
//! GitHub/GitLab public repository archive downloads feeding Pamu's canonical `.agents/skills`
//! staging, conflict-guard, and cross-CLI sync engine.

mod archive;
mod http;
mod registry;
mod source;

#[cfg(test)]
mod tests;

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use pamu_platform::fs_atomic::{TempDir, create_ephemeral_temp_dir};

use crate::{
    ExtensionsError,
    extensions::{
        ImportLocalSkillResult, InstallRemoteSkillRequest, ProviderConfigRoots,
        SearchRemoteSkillsRequest, SearchRemoteSkillsResult,
    },
};

use self::archive::stage_remote_zip_skill_package;
use super::{
    MAX_SKILL_ARCHIVE_BYTES, manage::install_staged_skill_for_platform, sync::HostPlatform,
};

pub use self::http::{
    BoxFuture, RedirectScope, RemoteHttpTransport, ReqwestRemoteTransport, is_ssrf_blocked_ip,
};
pub use self::source::{
    ParsedRemoteSkillSource, RemoteSkillHost, parse_remote_skill_source, validate_git_ref,
    validate_namespace_segment, validate_repo_name, validate_skill_id_hint, validate_subpath,
};

/// Default public skills directory search endpoint (overridable via `PAMU_SKILLS_REGISTRY_URL`).
pub const DEFAULT_SKILLS_REGISTRY_URL: &str = "https://skills.sh/api/search";

/// Environment variable overriding the default public skills directory search endpoint.
pub const SKILLS_REGISTRY_URL_ENV_VAR: &str = "PAMU_SKILLS_REGISTRY_URL";

/// Single-request timeout applied to public skills directory searches (15 s).
pub const SKILLS_REGISTRY_SEARCH_TIMEOUT_MS: u64 = 15_000;

/// Maximum response body size accepted from the public skills directory (2 MiB).
pub const SKILLS_REGISTRY_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of catalog results returned by a single directory search (`<= 50`).
pub const SKILLS_REGISTRY_MAX_RESULTS: usize = 50;

/// Maximum total download timeout for a public GitHub/GitLab repository skill archive (60 s).
pub const SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS: u64 = 60_000;

/// Maximum allowlisted HTTP redirect hops permitted per remote skill request.
pub const SKILLS_REMOTE_MAX_REDIRECTS: usize = 3;

/// Ephemeral downloaded repository archive ready for off-thread zip validation and installation.
pub(crate) struct DownloadedRemoteSkillArchive {
    _temp_dir: TempDir,
    pub(crate) archive_path: PathBuf,
    pub(crate) parsed: ParsedRemoteSkillSource,
}

/// Searches the public skills directory (`skills.sh` or `PAMU_SKILLS_REGISTRY_URL`) using
/// the production pinned-DNS HTTP transport under 15 s / 2 MiB / <= 50 bounds.
pub async fn search_remote_skills(
    request: &SearchRemoteSkillsRequest,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    let transport = ReqwestRemoteTransport;
    registry::search_skills_directory(request, None, &transport).await
}

/// Searches the public skills directory with an explicit registry URL override and HTTP transport.
pub async fn search_remote_skills_with_transport(
    request: &SearchRemoteSkillsRequest,
    registry_url_override: Option<&str>,
    transport: &dyn RemoteHttpTransport,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    registry::search_skills_directory(request, registry_url_override, transport).await
}

/// Searches the public skills directory using an injectable env-var lookup and HTTP transport.
pub async fn search_remote_skills_with_env_and_transport(
    request: &SearchRemoteSkillsRequest,
    env_lookup: impl FnOnce(&str) -> Option<String>,
    transport: &dyn RemoteHttpTransport,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    registry::search_skills_directory_with_env(request, None, env_lookup, transport).await
}

/// Parses, validates, and downloads a remote GitHub/GitLab skill archive to an ephemeral temp file
/// under the explicit allowlisted redirect policy and `32 MiB` archive cap.
pub(crate) async fn download_remote_skill_archive(
    request: &InstallRemoteSkillRequest,
    transport: &dyn RemoteHttpTransport,
) -> Result<DownloadedRemoteSkillArchive, ExtensionsError> {
    let parsed = parse_remote_skill_source(
        &request.source,
        request.git_ref.as_deref(),
        request.subpath.as_deref(),
        request.skill_id.as_deref(),
    )?;
    let archive_url = parsed.build_archive_url()?;
    let redirect_scope = match parsed.host {
        RemoteSkillHost::GitHub => RedirectScope::GitHubArchive,
        RemoteSkillHost::GitLab => RedirectScope::GitLabArchive,
    };

    let temp_dir = create_ephemeral_temp_dir("pamu-remote-skill-").map_err(|err| {
        ExtensionsError::SkillRemoteDownloadFailed(format!(
            "Failed to create archive download temp directory: {err}"
        ))
    })?;
    let archive_path = temp_dir.path().join("archive.zip");
    http::download_bounded_file_with_redirects(
        archive_url,
        &redirect_scope,
        &archive_path,
        MAX_SKILL_ARCHIVE_BYTES,
        Duration::from_millis(SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS),
        transport,
    )
    .await?;

    Ok(DownloadedRemoteSkillArchive {
        _temp_dir: temp_dir,
        archive_path,
        parsed,
    })
}

/// Stages and installs an already-downloaded remote archive into canonical `.agents/skills` and
/// triggers cross-CLI sync using Pamu's unified local skill import engine.
pub(crate) fn install_downloaded_remote_skill_for_platform(
    downloaded: &DownloadedRemoteSkillArchive,
    request: &InstallRemoteSkillRequest,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    platform: HostPlatform,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let staged = stage_remote_zip_skill_package(
        &downloaded.archive_path,
        downloaded.parsed.subpath.as_deref(),
        downloaded.parsed.skill_id.as_deref(),
        &downloaded.parsed.repo,
    )?;
    install_staged_skill_for_platform(
        staged,
        request.scope,
        execution_root,
        roots,
        manifest_path,
        request.overwrite_conflicts,
        platform,
    )
}

/// Downloads and installs a public GitHub/GitLab skill into canonical `.agents/skills` and
/// syncs non-native CLIs using the production HTTP transport.
pub async fn install_remote_skill_with_roots(
    request: &InstallRemoteSkillRequest,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let transport = ReqwestRemoteTransport;
    install_remote_skill_for_platform_and_transport(
        request,
        execution_root,
        roots,
        manifest_path,
        HostPlatform::current(),
        &transport,
    )
    .await
}

/// Platform- and transport-parameterized remote skill install orchestrator.
pub async fn install_remote_skill_for_platform_and_transport(
    request: &InstallRemoteSkillRequest,
    execution_root: Option<&Path>,
    roots: &ProviderConfigRoots,
    manifest_path: &Path,
    platform: HostPlatform,
    transport: &dyn RemoteHttpTransport,
) -> Result<ImportLocalSkillResult, ExtensionsError> {
    let downloaded = download_remote_skill_archive(request, transport).await?;
    let request_owned = request.clone();
    let exec_owned = execution_root.map(Path::to_path_buf);
    let roots_owned = roots.clone();
    let manifest_owned = manifest_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        install_downloaded_remote_skill_for_platform(
            &downloaded,
            &request_owned,
            exec_owned.as_deref(),
            &roots_owned,
            &manifest_owned,
            platform,
        )
    })
    .await
    .map_err(|_| {
        ExtensionsError::InvalidConfig("Remote skill installation task interrupted".into())
    })?
}
