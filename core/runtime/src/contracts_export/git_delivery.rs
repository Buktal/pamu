//! Single-source TypeScript constant exports for Git remote delivery and multi-forge PR/MR review.

use std::fmt::Write as _;

use crate::{
    GH_CLI_MAX_CONCURRENCY, GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS,
    PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
    git_delivery::GIT_REMOTE_SYNC_TIMEOUT_MS,
    pull_requests::{
        GH_CLI_TIMEOUT_MS, GIT_PUSH_TIMEOUT_MS, GITLAB_MAX_CHILD_PIPELINES,
        GITLAB_PIPELINE_FETCH_CONCURRENCY, GLAB_CLI_MAX_CONCURRENCY, GLAB_CLI_TIMEOUT_MS,
        PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES, PR_REVIEW_COMMENTS_PER_THREAD_MAX,
        PR_REVIEW_THREADS_MAX_ITEMS,
    },
};

/// Appends single-source numeric constants for Git remote delivery, push bounds, and PR/MR CLI caps.
pub(super) fn push_git_delivery_and_pr_consts(out: &mut String) {
    let entries: &[(&str, u128)] = &[
        ("GIT_PUSH_TIMEOUT_MS", GIT_PUSH_TIMEOUT_MS as u128),
        (
            "GIT_REMOTE_SYNC_TIMEOUT_MS",
            GIT_REMOTE_SYNC_TIMEOUT_MS as u128,
        ),
        (
            "GIT_PUSH_MAX_OUTPUT_BYTES",
            GIT_PUSH_MAX_OUTPUT_BYTES as u128,
        ),
        (
            "GIT_PUSH_PREVIEW_MAX_COMMITS",
            GIT_PUSH_PREVIEW_MAX_COMMITS as u128,
        ),
        ("GH_CLI_TIMEOUT_MS", GH_CLI_TIMEOUT_MS as u128),
        ("GH_CLI_MAX_CONCURRENCY", GH_CLI_MAX_CONCURRENCY as u128),
        ("GLAB_CLI_TIMEOUT_MS", GLAB_CLI_TIMEOUT_MS as u128),
        ("GLAB_CLI_MAX_CONCURRENCY", GLAB_CLI_MAX_CONCURRENCY as u128),
        (
            "GITLAB_MAX_CHILD_PIPELINES",
            GITLAB_MAX_CHILD_PIPELINES as u128,
        ),
        (
            "GITLAB_PIPELINE_FETCH_CONCURRENCY",
            GITLAB_PIPELINE_FETCH_CONCURRENCY as u128,
        ),
        (
            "PR_REVIEW_THREADS_MAX_ITEMS",
            PR_REVIEW_THREADS_MAX_ITEMS as u128,
        ),
        (
            "PR_REVIEW_COMMENTS_PER_THREAD_MAX",
            PR_REVIEW_COMMENTS_PER_THREAD_MAX as u128,
        ),
        ("PR_CHECK_LOG_MAX_BYTES", PR_CHECK_LOG_MAX_BYTES as u128),
        ("PR_CHECK_LOG_MAX_LINES", PR_CHECK_LOG_MAX_LINES as u128),
        ("PR_CACHE_MAX_ENTRIES", PR_CACHE_MAX_ENTRIES as u128),
        ("PR_CACHE_TTL_MS", PR_CACHE_TTL_MS as u128),
    ];
    for &(name, value) in entries {
        writeln!(out, "export const {name} = {value};").expect("write git-delivery constant");
    }
}
