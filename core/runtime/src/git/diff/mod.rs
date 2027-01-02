//! Single-file Git diff execution enforcing the 8 MiB hard cap, diff config guardrails,
//! binary detection, untracked unified diff generation, bounded full-file context loading,
//! and cumulative `Branch vs Base` diff dispatch.

mod branch_diff;

use std::{collections::HashMap, fs::File, io::Read, path::Path};

use crate::{
    RuntimeError,
    git::{
        cli::{
            DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, contains_nul_byte,
            decode_utf8_prefix_tolerant, literal_pathspec, map_git_command_error,
            normalize_git_posix_path, validate_and_resolve_repo_path,
        },
        types::{
            GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitDiffResult, GitDiffScope,
            GitUnavailableReason,
        },
    },
};

/// Reads the bounded single-file unified diff (unstaged, staged, untracked, or branch-vs-base) for one workspace path.
pub(crate) fn collect_file_diff(
    cli: &GitCli,
    workspace_path: &Path,
    raw_path: &str,
    scope: GitDiffScope,
) -> Result<GitDiffResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_rel_path = validate_and_resolve_repo_path(&repo, raw_path)?;

    if scope == GitDiffScope::BranchVsBase {
        return branch_diff::collect_branch_file_diff(cli, &repo, &repo_rel_path);
    }

    let mut args = vec![
        "-c".to_string(),
        "diff.relative=false".to_string(),
        "-c".to_string(),
        "diff.suppressBlankEmpty=false".to_string(),
        "diff".to_string(),
        "--no-color".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
        "--src-prefix=a/".to_string(),
        "--dst-prefix=b/".to_string(),
    ];
    if scope == GitDiffScope::Staged {
        args.push("--cached".to_string());
    }
    args.push("--".to_string());
    args.push(literal_pathspec(&repo_rel_path));

    let output = cli.run_diff(&repo.repo_root, &args)?;

    if output.truncated {
        if contains_nul_byte(&output.stdout) {
            return Ok(binary_diff_result(repo_rel_path, scope));
        }
        let patch = decode_utf8_prefix_tolerant(&output.stdout);
        return Ok(GitDiffResult {
            path: repo_rel_path,
            scope,
            patch,
            old_content: None,
            new_content: None,
            is_binary: false,
            truncated: true,
            byte_length: output.total_stdout_bytes,
            limit_bytes: GIT_DIFF_MAX_BYTES,
        });
    }

    if output.exit_code != Some(0) {
        return Err(map_git_command_error("git diff", &output));
    }

    if output.stdout.is_empty() && scope == GitDiffScope::Unstaged {
        let abs_path = repo.repo_root.join(&repo_rel_path);
        let is_regular_file = std::fs::symlink_metadata(&abs_path)
            .ok()
            .is_some_and(|meta| meta.file_type().is_file());
        if is_regular_file && is_untracked_file(cli, &repo.repo_root, &repo_rel_path) {
            return build_untracked_file_diff(&abs_path, repo_rel_path);
        }
    }

    if contains_nul_byte(&output.stdout) {
        return Ok(binary_diff_result(repo_rel_path, scope));
    }

    let patch = decode_utf8_prefix_tolerant(&output.stdout);
    if is_git_binary_patch(&patch) {
        return Ok(binary_diff_result(repo_rel_path, scope));
    }

    let byte_length = output.total_stdout_bytes;
    let (old_content, new_content) = if patch.is_empty() {
        (None, None)
    } else {
        load_complete_diff_contents(cli, &repo, &repo_rel_path, scope, &patch)
    };

    Ok(GitDiffResult {
        path: repo_rel_path,
        scope,
        patch,
        old_content,
        new_content,
        is_binary: false,
        truncated: false,
        byte_length,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    })
}

/// Checks whether `repo_rel_path` is not tracked in the current Git index.
fn is_untracked_file(cli: &GitCli, repo_root: &Path, repo_rel_path: &str) -> bool {
    let args = vec![
        "ls-files".to_string(),
        "--error-unmatch".to_string(),
        "--".to_string(),
        literal_pathspec(repo_rel_path),
    ];
    match cli.run_owned(repo_root, &args, &[]) {
        Ok(out) => out.exit_code != Some(0),
        Err(_) => false,
    }
}

/// Builds a bounded unified diff for an untracked working-tree file without invoking `--no-index`.
fn build_untracked_file_diff(
    absolute_path: &Path,
    repo_rel_path: String,
) -> Result<GitDiffResult, RuntimeError> {
    let mut file = File::open(absolute_path)?;
    let max_read = (GIT_DIFF_MAX_BYTES as usize) + 1;
    let mut raw = Vec::new();
    let mut handle = (&mut file).take(max_read as u64);
    handle.read_to_end(&mut raw)?;

    if contains_nul_byte(&raw) {
        return Ok(binary_diff_result(repo_rel_path, GitDiffScope::Unstaged));
    }

    if raw.len() as u64 > GIT_DIFF_MAX_BYTES {
        let total_file_bytes = std::fs::metadata(absolute_path)
            .map(|meta| meta.len())
            .unwrap_or(raw.len() as u64);
        let prefix_len = raw.len().min(GIT_DIFF_TRUNCATED_PREFIX_BYTES);
        let text_prefix = decode_utf8_prefix_tolerant(&raw[..prefix_len]);
        let patch = format_untracked_patch_prefix(&repo_rel_path, &text_prefix);
        return Ok(GitDiffResult {
            path: repo_rel_path,
            scope: GitDiffScope::Unstaged,
            patch,
            old_content: None,
            new_content: None,
            is_binary: false,
            truncated: true,
            byte_length: total_file_bytes.max(GIT_DIFF_MAX_BYTES + 1),
            limit_bytes: GIT_DIFF_MAX_BYTES,
        });
    }

    let content = decode_utf8_prefix_tolerant(&raw);
    let patch = format_full_untracked_patch(&repo_rel_path, &content);
    let patch_bytes = patch.len() as u64;

    if patch_bytes > GIT_DIFF_MAX_BYTES {
        let prefix_bytes = patch.as_bytes();
        let cut = prefix_bytes.len().min(GIT_DIFF_TRUNCATED_PREFIX_BYTES);
        return Ok(GitDiffResult {
            path: repo_rel_path,
            scope: GitDiffScope::Unstaged,
            patch: decode_utf8_prefix_tolerant(&prefix_bytes[..cut]),
            old_content: None,
            new_content: None,
            is_binary: false,
            truncated: true,
            byte_length: patch_bytes,
            limit_bytes: GIT_DIFF_MAX_BYTES,
        });
    }

    Ok(GitDiffResult {
        path: repo_rel_path,
        scope: GitDiffScope::Unstaged,
        patch,
        old_content: Some(String::new()),
        new_content: Some(content),
        is_binary: false,
        truncated: false,
        byte_length: patch_bytes,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    })
}

/// Formats a complete unified diff patch for an untracked text file.
fn format_full_untracked_patch(repo_rel_path: &str, content: &str) -> String {
    let normalized = content.replace("\r\n", "\n");
    let mut out = format!(
        "diff --git a/{repo_rel_path} b/{repo_rel_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{repo_rel_path}\n"
    );
    if normalized.is_empty() {
        return out;
    }
    let has_trailing_newline = normalized.ends_with('\n');
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    if has_trailing_newline {
        lines.pop();
    }
    out.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
    for line in lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    if !has_trailing_newline {
        out.push_str("\\ No newline at end of file\n");
    }
    out
}

/// Formats a bounded truncated unified diff prefix for an oversized untracked text file.
fn format_untracked_patch_prefix(repo_rel_path: &str, text_prefix: &str) -> String {
    let full = format_full_untracked_patch(repo_rel_path, text_prefix);
    let bytes = full.as_bytes();
    if bytes.len() <= GIT_DIFF_TRUNCATED_PREFIX_BYTES {
        return full;
    }
    decode_utf8_prefix_tolerant(&bytes[..GIT_DIFF_TRUNCATED_PREFIX_BYTES])
}

/// Inspects a unified diff header to classify rename, new-file, and deleted-file markers.
fn parse_patch_header_flags(patch: &str) -> (bool, bool, bool) {
    let header = patch.split("\n@@ ").next().unwrap_or(patch);
    let is_rename = header.contains("\nrename from ");
    let is_new_file =
        !is_rename && (header.contains("\nnew file mode ") || header.contains("\n--- /dev/null\n"));
    let is_deleted_file = !is_rename
        && (header.contains("\ndeleted file mode ") || header.contains("\n+++ /dev/null\n"));
    (is_rename, is_new_file, is_deleted_file)
}

/// Loads bounded `oldContent` and `newContent` pairs for `<CodeView>` context expansion; omits both if either fails.
fn load_complete_diff_contents(
    cli: &GitCli,
    repo: &ResolvedRepository,
    repo_rel_path: &str,
    scope: GitDiffScope,
    patch: &str,
) -> (Option<String>, Option<String>) {
    let (is_rename, is_new_file, is_deleted_file) = parse_patch_header_flags(patch);

    let (old_content, new_content) = match scope {
        GitDiffScope::Staged => {
            let staged_rename_src = if is_rename || is_new_file {
                resolve_rename_source_from_name_status(
                    cli,
                    &repo.repo_root,
                    &["diff", "--cached", "--name-status", "-z", "-M"],
                    repo_rel_path,
                )
            } else {
                None
            };
            let old = if let Some(src_path) = staged_rename_src.as_deref() {
                read_git_blob_bounded(cli, &repo.repo_root, "HEAD", src_path)
            } else if is_new_file {
                Some(String::new())
            } else {
                read_git_blob_bounded(cli, &repo.repo_root, "HEAD", repo_rel_path)
            };
            let new = if is_deleted_file {
                Some(String::new())
            } else {
                read_git_blob_bounded(cli, &repo.repo_root, "", repo_rel_path)
            };
            (old, new)
        }
        GitDiffScope::Unstaged => {
            let old = if is_new_file {
                Some(String::new())
            } else {
                read_git_blob_bounded(cli, &repo.repo_root, "", repo_rel_path)
            };
            let new = if is_deleted_file {
                Some(String::new())
            } else {
                read_worktree_file_bounded(&repo.repo_root.join(repo_rel_path))
            };
            (old, new)
        }
        GitDiffScope::BranchVsBase => (None, None),
    };

    // Never return a half-populated content pair so UI never misinterprets an unreadable blob as an empty file.
    match (old_content, new_content) {
        (Some(before), Some(after)) => (Some(before), Some(after)),
        _ => (None, None),
    }
}

/// Resolves the rename source `old_path` matching `repo_rel_path` from a `git diff --name-status -z -M` invocation.
fn resolve_rename_source_from_name_status(
    cli: &GitCli,
    repo_root: &Path,
    args: &[&str],
    repo_rel_path: &str,
) -> Option<String> {
    let output = cli
        .run(repo_root, args, &[], DEFAULT_GIT_METADATA_MAX_BYTES, None)
        .ok()?;
    if !output.succeeded() {
        return None;
    }
    let raw = output.stdout_lossy();
    let mut parts = raw.split('\0').filter(|item| !item.is_empty());
    while let Some(status) = parts.next() {
        if status.starts_with('R') || status.starts_with('C') {
            let old_p = parts.next()?;
            let new_p = parts.next()?;
            if status.starts_with('R') && normalize_git_posix_path(new_p) == repo_rel_path {
                return Some(normalize_git_posix_path(old_p));
            }
        } else {
            let _ = parts.next()?;
        }
    }
    None
}

/// Reads a Git blob (`<ref>:<path>`) up to `GIT_DIFF_MAX_BYTES`, returning `None` if missing, oversized, or binary.
pub(in crate::git) fn read_git_blob_bounded(
    cli: &GitCli,
    repo_root: &Path,
    git_ref: &str,
    repo_rel_path: &str,
) -> Option<String> {
    let spec = format!("{git_ref}:{repo_rel_path}");
    let output = cli
        .run(
            repo_root,
            &["show", &spec],
            &[],
            GIT_DIFF_MAX_BYTES as usize,
            None,
        )
        .ok()?;
    if !output.succeeded() || contains_nul_byte(&output.stdout) {
        return None;
    }
    Some(decode_utf8_prefix_tolerant(&output.stdout))
}

/// Reads a working-tree file up to `GIT_DIFF_MAX_BYTES`, returning `None` if missing, oversized, or binary.
fn read_worktree_file_bounded(path: &Path) -> Option<String> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > GIT_DIFF_MAX_BYTES {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(metadata.len() as usize);
    (&mut file)
        .take(GIT_DIFF_MAX_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() as u64 > GIT_DIFF_MAX_BYTES || contains_nul_byte(&buf) {
        return None;
    }
    Some(decode_utf8_prefix_tolerant(&buf))
}

/// Detects Git's standard binary diff markers in unified patch output.
pub(in crate::git) fn is_git_binary_patch(patch: &str) -> bool {
    patch.contains("GIT binary patch")
        || patch
            .lines()
            .any(|line| line.starts_with("Binary files ") && line.ends_with(" differ"))
}

/// Builds a standardized binary `GitDiffResult` with an empty patch.
fn binary_diff_result(path: String, scope: GitDiffScope) -> GitDiffResult {
    GitDiffResult {
        path,
        scope,
        patch: String::new(),
        old_content: None,
        new_content: None,
        is_binary: true,
        truncated: false,
        byte_length: 0,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    }
}

/// Converts a repository-resolution unavailability reason into the matching `RuntimeError`.
pub(crate) fn unavailable_reason_to_error(reason: GitUnavailableReason) -> RuntimeError {
    match reason {
        GitUnavailableReason::GitUnavailable => {
            RuntimeError::Git(crate::error::GitError::Unavailable)
        }
        GitUnavailableReason::NotRepository => {
            RuntimeError::Git(crate::error::GitError::NotRepository)
        }
        GitUnavailableReason::WorkspaceUnavailable => {
            RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceNotFound)
        }
    }
}

/// Parsed per-file line statistics from `git diff --numstat -z`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct NumstatEntry {
    pub additions: u64,
    pub deletions: u64,
    pub is_binary: bool,
}

/// Runs `git diff [--cached] --numstat -z --find-renames --` and parses per-file line counts.
pub(crate) fn read_diff_numstat(
    cli: &GitCli,
    repo_root: &Path,
    cached: bool,
) -> Result<HashMap<String, NumstatEntry>, RuntimeError> {
    let (args, label): (&[&str], &str) = if cached {
        (
            &[
                "diff",
                "--cached",
                "--numstat",
                "-z",
                "--find-renames",
                "--",
            ],
            "git diff --cached --numstat",
        )
    } else {
        (
            &["diff", "--numstat", "-z", "--find-renames", "--"],
            "git diff --numstat",
        )
    };
    let output = cli.run(repo_root, args, &[], DEFAULT_GIT_METADATA_MAX_BYTES, None)?;
    if !output.succeeded() {
        return Err(map_git_command_error(label, &output));
    }
    Ok(parse_numstat_z(&output.stdout_lossy()))
}

/// Parses `git diff --numstat -z` output (including NUL-separated rename entries) into a path map.
pub(crate) fn parse_numstat_z(stdout: &str) -> HashMap<String, NumstatEntry> {
    let records: Vec<&str> = stdout.split('\0').collect();
    let mut stats = HashMap::new();
    let mut index = 0usize;

    while index < records.len() {
        let record = records[index];
        index += 1;
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(3, '\t');
        let Some(added_raw) = fields.next() else {
            continue;
        };
        let Some(removed_raw) = fields.next() else {
            continue;
        };
        let Some(path_field) = fields.next() else {
            continue;
        };

        let is_binary = added_raw == "-" || removed_raw == "-";
        let additions = added_raw.parse::<u64>().unwrap_or(0);
        let deletions = removed_raw.parse::<u64>().unwrap_or(0);
        let entry = NumstatEntry {
            additions,
            deletions,
            is_binary,
        };

        if !path_field.is_empty() {
            stats.insert(normalize_git_posix_path(path_field), entry);
        } else {
            // Rename format under `-z`: empty third field followed by `<old>\0<new>\0`.
            let _old_path = records.get(index).copied().unwrap_or("");
            let new_path = records.get(index + 1).copied().unwrap_or("");
            index += 2;
            if !new_path.is_empty() {
                stats.insert(normalize_git_posix_path(new_path), entry);
            }
        }
    }

    stats
}
