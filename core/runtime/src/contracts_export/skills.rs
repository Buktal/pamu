//! Single-source TypeScript constant exports for canonical skill packaging and remote skill sources.

use std::fmt::Write as _;

use crate::{
    DEFAULT_SKILLS_REGISTRY_URL, MAX_SKILL_ARCHIVE_BYTES, MAX_SKILL_DIRECTORY_DEPTH,
    MAX_SKILL_FILES, MAX_SKILL_UNPACKED_BYTES, SKILLS_REGISTRY_MAX_RESPONSE_BYTES,
    SKILLS_REGISTRY_MAX_RESULTS, SKILLS_REGISTRY_SEARCH_TIMEOUT_MS,
    SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS, SKILLS_REMOTE_MAX_REDIRECTS,
};

/// Appends single-source numeric and URL constants for local and remote skill installation.
pub(super) fn push_skills_consts(out: &mut String) {
    let numeric: &[(&str, u128)] = &[
        ("MAX_SKILL_ARCHIVE_BYTES", MAX_SKILL_ARCHIVE_BYTES as u128),
        ("MAX_SKILL_UNPACKED_BYTES", MAX_SKILL_UNPACKED_BYTES as u128),
        ("MAX_SKILL_FILES", MAX_SKILL_FILES as u128),
        (
            "MAX_SKILL_DIRECTORY_DEPTH",
            MAX_SKILL_DIRECTORY_DEPTH as u128,
        ),
        (
            "SKILLS_REGISTRY_SEARCH_TIMEOUT_MS",
            SKILLS_REGISTRY_SEARCH_TIMEOUT_MS as u128,
        ),
        (
            "SKILLS_REGISTRY_MAX_RESPONSE_BYTES",
            SKILLS_REGISTRY_MAX_RESPONSE_BYTES as u128,
        ),
        (
            "SKILLS_REGISTRY_MAX_RESULTS",
            SKILLS_REGISTRY_MAX_RESULTS as u128,
        ),
        (
            "SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS",
            SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS as u128,
        ),
        (
            "SKILLS_REMOTE_MAX_REDIRECTS",
            SKILLS_REMOTE_MAX_REDIRECTS as u128,
        ),
    ];
    for &(name, value) in numeric {
        writeln!(out, "export const {name} = {value};").expect("write skill constant");
    }
    let encoded = serde_json::to_string(DEFAULT_SKILLS_REGISTRY_URL)
        .expect("encode DEFAULT_SKILLS_REGISTRY_URL");
    writeln!(out, "export const DEFAULT_SKILLS_REGISTRY_URL = {encoded};")
        .expect("write DEFAULT_SKILLS_REGISTRY_URL");
}
