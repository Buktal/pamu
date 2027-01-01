//! Aggregates workspace Git status snapshots from `git status --porcelain=v2 -z`,
//! staged/unstaged `--numstat -z`, `HEAD` resolution, identity config, and bounded untracked line counts.

use std::{collections::HashMap, fs::File, io::Read, path::Path};

use uuid::Uuid;

use crate::RuntimeError;

use super::{
    cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, detect_operation_in_progress,
        map_git_command_error, normalize_git_posix_path, to_workspace_relative_path,
    },
    remote_status::{LocalRemoteStatus, collect_local_remote_status},
    types::{GitChangeEntry, GitChangeKind, GitStatusSnapshot, GitStatusSummary},
};

/// Maximum file size (1 MiB) scanned when counting lines for an untracked file during status refresh.
const UNTRACKED_LINE_COUNT_MAX_BYTES: usize = 1024 * 1024;

/// Maximum prepared merge/cherry-pick/revert message size (16 KiB) pre-filled into the commit dialog.
const MAX_PREPARED_COMMIT_MSG_BYTES: usize = 16 * 1024;

/// Maximum number of untracked files whose lines are counted per status refresh to keep large trees responsive.
const UNTRACKED_LINE_COUNT_MAX_FILES: usize = 512;

/// Parsed per-file line statistics from `git diff --numstat -z`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct NumstatEntry {
    pub additions: u64,
    pub deletions: u64,
    pub is_binary: bool,
}

/// Parsed porcelain v2 status header and raw file records.
#[derive(Debug, Default)]
pub(crate) struct ParsedPorcelainStatus {
    pub branch_name: Option<String>,
    pub detached_head: bool,
    pub head_oid: Option<String>,
    pub upstream_branch: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub entries: Vec<PorcelainEntry>,
}

/// Compact context struct supplying inputs to `build_status_summary`.
struct StatusSummaryInputs<'a> {
    repo: &'a ResolvedRepository,
    current_branch: Option<String>,
    detached_head: bool,
    head_oid: Option<String>,
    remote: LocalRemoteStatus,
    staged: &'a [GitChangeEntry],
    unstaged: &'a [GitChangeEntry],
    conflicted_count: usize,
    user_name: Option<String>,
    user_email: Option<String>,
    operation_in_progress: Option<super::types::GitOperationInProgress>,
    prepared_commit_message: Option<String>,
    head_commit_message: Option<String>,
}

/// One parsed entry from `git status --porcelain=v2 -z`.
#[derive(Clone, Debug)]
pub(crate) struct PorcelainEntry {
    pub path: String,
    pub original_path: Option<String>,
    pub x: char,
    pub y: char,
    pub is_untracked: bool,
    pub is_conflicted: bool,
}

/// Collects a full `GitStatusSnapshot` for an already-resolved repository.
pub(crate) fn collect_status_for_resolved(
    cli: &GitCli,
    workspace_id: Uuid,
    repo: &ResolvedRepository,
) -> Result<GitStatusSnapshot, RuntimeError> {
    let status_out = run_porcelain_status(cli, &repo.repo_root)?;
    let parsed = parse_status_porcelain_v2(&status_out.stdout_lossy());
    let has_staged = parsed.entries.iter().any(|entry| {
        !entry.is_conflicted && !entry.is_untracked && entry.x != '.' && entry.x != ' '
    });
    let has_unstaged = parsed.entries.iter().any(|entry| {
        entry.is_conflicted || (!entry.is_untracked && entry.y != '.' && entry.y != ' ')
    });
    let staged_stats = if has_staged {
        read_diff_numstat(cli, &repo.repo_root, true)?
    } else {
        HashMap::new()
    };
    let unstaged_stats = if has_unstaged {
        read_diff_numstat(cli, &repo.repo_root, false)?
    } else {
        HashMap::new()
    };

    let config = read_git_config_snapshot(cli, &repo.repo_root);
    let user_name = config.get_non_empty("user.name");
    let user_email = config.get_non_empty("user.email");
    let operation_in_progress = detect_operation_in_progress(&repo.git_dir);
    let prepared_commit_message =
        read_prepared_commit_message(&repo.git_dir, operation_in_progress);
    let head_commit_message = parsed
        .head_oid
        .as_deref()
        .and_then(|_| read_head_commit_message(cli, &repo.repo_root));
    let remote =
        collect_local_remote_status(cli, &repo.repo_root, &repo.git_common_dir, &parsed, &config);

    let (staged, unstaged, conflicted_count) =
        classify_porcelain_entries(repo, parsed.entries, &staged_stats, &unstaged_stats);
    let summary = build_status_summary(StatusSummaryInputs {
        repo,
        current_branch: parsed.branch_name,
        detached_head: parsed.detached_head,
        head_oid: parsed.head_oid,
        remote,
        staged: &staged,
        unstaged: &unstaged,
        conflicted_count,
        user_name,
        user_email,
        operation_in_progress,
        prepared_commit_message,
        head_commit_message,
    });

    Ok(GitStatusSnapshot {
        workspace_id,
        worktree_path: None,
        execution_root_key: repo.repo_lock_key.clone(),
        summary,
        unstaged,
        staged,
    })
}

/// Runs `git diff [--cached] --numstat -z --find-renames --` and parses per-file line counts.
fn read_diff_numstat(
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

/// Partitions parsed porcelain entries into staged and unstaged lists enriched with line statistics.
fn classify_porcelain_entries(
    repo: &ResolvedRepository,
    entries: Vec<PorcelainEntry>,
    staged_stats: &HashMap<String, NumstatEntry>,
    unstaged_stats: &HashMap<String, NumstatEntry>,
) -> (Vec<GitChangeEntry>, Vec<GitChangeEntry>, usize) {
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked_counted = 0usize;
    let mut conflicted_count = 0usize;

    for entry in entries {
        let ws_rel = to_workspace_relative_path(&entry.path, repo.workspace_prefix.as_deref());
        if entry.is_conflicted {
            conflicted_count += 1;
            let stat = unstaged_stats.get(&entry.path).copied().unwrap_or_default();
            unstaged.push(GitChangeEntry {
                path: entry.path,
                workspace_relative_path: ws_rel,
                original_path: entry.original_path,
                kind: GitChangeKind::Conflicted,
                additions: stat.additions,
                deletions: stat.deletions,
                is_binary: stat.is_binary,
                staged: false,
                conflicted: true,
                untracked: false,
            });
            continue;
        }

        if entry.is_untracked {
            let (additions, is_binary) = if untracked_counted < UNTRACKED_LINE_COUNT_MAX_FILES {
                untracked_counted += 1;
                count_untracked_file_lines(&repo.repo_root.join(&entry.path))
            } else {
                (0, false)
            };
            unstaged.push(GitChangeEntry {
                path: entry.path,
                workspace_relative_path: ws_rel,
                original_path: None,
                kind: GitChangeKind::Untracked,
                additions,
                deletions: 0,
                is_binary,
                staged: false,
                conflicted: false,
                untracked: true,
            });
            continue;
        }

        if entry.x != '.' && entry.x != ' ' {
            let stat = staged_stats.get(&entry.path).copied().unwrap_or_default();
            staged.push(GitChangeEntry {
                path: entry.path.clone(),
                workspace_relative_path: ws_rel.clone(),
                original_path: entry.original_path.clone(),
                kind: status_char_to_kind(entry.x),
                additions: stat.additions,
                deletions: stat.deletions,
                is_binary: stat.is_binary,
                staged: true,
                conflicted: false,
                untracked: false,
            });
        }

        if entry.y != '.' && entry.y != ' ' {
            let stat = unstaged_stats.get(&entry.path).copied().unwrap_or_default();
            unstaged.push(GitChangeEntry {
                path: entry.path,
                workspace_relative_path: ws_rel,
                original_path: if entry.x == '.' {
                    entry.original_path
                } else {
                    None
                },
                kind: status_char_to_kind(entry.y),
                additions: stat.additions,
                deletions: stat.deletions,
                is_binary: stat.is_binary,
                staged: false,
                conflicted: false,
                untracked: false,
            });
        }
    }

    (staged, unstaged, conflicted_count)
}

/// Builds the aggregated `GitStatusSummary` from resolved repository geometry and classified entries.
fn build_status_summary(inputs: StatusSummaryInputs<'_>) -> GitStatusSummary {
    let total_additions = inputs
        .staged
        .iter()
        .chain(inputs.unstaged.iter())
        .map(|entry| entry.additions)
        .sum();
    let total_deletions = inputs
        .staged
        .iter()
        .chain(inputs.unstaged.iter())
        .map(|entry| entry.deletions)
        .sum();

    GitStatusSummary {
        available: true,
        reason: None,
        repo_root: Some(inputs.repo.repo_root_str.clone()),
        workspace_prefix: inputs.repo.workspace_prefix.clone(),
        current_branch: inputs.current_branch,
        detached_head: inputs.detached_head,
        head_oid: inputs.head_oid,
        upstream_branch: inputs.remote.upstream_branch,
        ahead_count: inputs.remote.ahead_count,
        behind_count: inputs.remote.behind_count,
        default_branch: inputs.remote.default_branch,
        remotes: inputs.remote.remotes,
        dirty: !inputs.staged.is_empty() || !inputs.unstaged.is_empty(),
        unstaged_count: inputs.unstaged.len(),
        staged_count: inputs.staged.len(),
        conflicted_count: inputs.conflicted_count,
        total_additions,
        total_deletions,
        user_name: inputs.user_name,
        user_email: inputs.user_email,
        operation_in_progress: inputs.operation_in_progress,
        prepared_commit_message: inputs.prepared_commit_message,
        head_commit_message: inputs.head_commit_message,
    }
}

/// Reads the full `HEAD` commit message bounded to `MAX_PREPARED_COMMIT_MSG_BYTES` for amend prefill.
fn read_head_commit_message(cli: &GitCli, repo_root: &Path) -> Option<String> {
    let out = cli
        .run(
            repo_root,
            &["log", "-1", "--format=%B", "HEAD"],
            &[],
            MAX_PREPARED_COMMIT_MSG_BYTES,
            None,
        )
        .ok()?;
    if !out.succeeded() || out.truncated {
        return None;
    }
    let trimmed = out
        .stdout_lossy()
        .trim_end_matches(['\r', '\n'])
        .to_string();
    (!trimmed.trim().is_empty()).then_some(trimmed)
}

/// Reads and sanitizes `.git/MERGE_MSG` (or `SQUASH_MSG`) during paused merge/cherry-pick/revert ops.
fn read_prepared_commit_message(
    git_dir: &Path,
    op: Option<super::types::GitOperationInProgress>,
) -> Option<String> {
    use super::types::GitOperationInProgress;
    if !matches!(
        op,
        Some(
            GitOperationInProgress::Merge
                | GitOperationInProgress::CherryPick
                | GitOperationInProgress::Revert
        )
    ) {
        return None;
    }
    for name in ["MERGE_MSG", "SQUASH_MSG"] {
        let candidate = git_dir.join(name);
        let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
            continue;
        };
        if !meta.file_type().is_file()
            || pamu_platform::paths::is_symlink_or_name_surrogate(&candidate, &meta).unwrap_or(true)
        {
            continue;
        }
        let Ok(file) = File::open(&candidate) else {
            continue;
        };
        let mut buf = Vec::new();
        if file
            .take((MAX_PREPARED_COMMIT_MSG_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .is_err()
            || buf.len() > MAX_PREPARED_COMMIT_MSG_BYTES
        {
            continue;
        }
        let raw = String::from_utf8_lossy(&buf);
        let cleaned: Vec<&str> = raw
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .collect();
        let trimmed = cleaned.join("\n").trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    None
}

/// Runs `git status --porcelain=v2 --branch --untracked-files=all -z`, falling back to `normal` if truncated.
fn run_porcelain_status(
    cli: &GitCli,
    repo_root: &Path,
) -> Result<super::cli::GitOutput, RuntimeError> {
    let detailed = cli.run(
        repo_root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if detailed.succeeded() {
        return Ok(detailed);
    }
    if detailed.truncated {
        let collapsed = cli.run(
            repo_root,
            &[
                "status",
                "--porcelain=v2",
                "--branch",
                "--untracked-files=normal",
                "-z",
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if collapsed.succeeded() {
            return Ok(collapsed);
        }
        return Err(map_git_command_error("git status", &collapsed));
    }
    Err(map_git_command_error("git status", &detailed))
}

/// Parsed snapshot of `git config --list --null` with last-value-wins precedence and remote discovery.
#[derive(Debug, Default)]
pub(crate) struct GitConfigSnapshot {
    entries: HashMap<String, Option<String>>,
    remotes: Vec<String>,
}

impl GitConfigSnapshot {
    /// Returns the trimmed non-empty value for `key` (case-insensitive section/key, case-sensitive subsection).
    pub(crate) fn get_non_empty(&self, key: &str) -> Option<String> {
        let normalized = normalize_git_config_key(key);
        let value = self.entries.get(&normalized)?.as_deref()?;
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    /// Returns configured remote names discovered from `remote.<name>.{url,fetch,vcs}` in config order.
    pub(crate) fn configured_remotes(&self) -> Vec<String> {
        self.remotes.clone()
    }
}

/// Normalizes a Git config key by lowercasing `<section>` and `<variable>` while preserving `<subsection>` case.
pub(crate) fn normalize_git_config_key(raw: &str) -> String {
    let Some(first_dot) = raw.find('.') else {
        return raw.to_ascii_lowercase();
    };
    let last_dot = raw.rfind('.').unwrap_or(first_dot);
    let section = raw[..first_dot].to_ascii_lowercase();
    let variable = raw[last_dot + 1..].to_ascii_lowercase();
    if first_dot == last_dot {
        format!("{section}.{variable}")
    } else {
        let subsection = &raw[first_dot + 1..last_dot];
        format!("{section}.{subsection}.{variable}")
    }
}

/// Parses NUL-delimited `git config --list --null` output with last-value-wins precedence.
pub(crate) fn parse_git_config_list_null(stdout: &str) -> GitConfigSnapshot {
    let mut snapshot = GitConfigSnapshot::default();
    for record in stdout.split('\0') {
        if record.is_empty() {
            continue;
        }
        let (raw_key, value) = match record.split_once('\n') {
            Some((key, val)) => (key, Some(val.to_string())),
            None => (record, None),
        };
        let normalized = normalize_git_config_key(raw_key);
        if let Some(rest) = normalized.strip_prefix("remote.")
            && let Some((remote_name, variable)) = rest.rsplit_once('.')
            && !remote_name.is_empty()
            && matches!(variable, "url" | "fetch" | "vcs")
            && !snapshot
                .remotes
                .iter()
                .any(|existing| existing == remote_name)
        {
            snapshot.remotes.push(remote_name.to_string());
        }
        snapshot.entries.insert(normalized, value);
    }
    snapshot
}

/// Reads all effective Git configuration entries in one `git config --list --null` subprocess.
pub(crate) fn read_git_config_snapshot(cli: &GitCli, repo_root: &Path) -> GitConfigSnapshot {
    let Ok(output) = cli.run(
        repo_root,
        &["config", "--list", "--null"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        return GitConfigSnapshot::default();
    };
    if !output.succeeded() {
        return GitConfigSnapshot::default();
    }
    parse_git_config_list_null(&output.stdout_lossy())
}

/// Checks whether the repository index currently contains any unmerged conflict entries.
pub(crate) fn has_unresolved_conflicts(
    cli: &GitCli,
    repo_root: &Path,
) -> Result<bool, RuntimeError> {
    let output = cli.run(
        repo_root,
        &["ls-files", "--unmerged", "-z"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git ls-files --unmerged", &output));
    }
    Ok(!output.stdout.is_empty())
}

/// Reads an optional `git config --get <key>` value, returning `None` when unset.
pub(crate) fn read_optional_git_config(
    cli: &GitCli,
    repo_root: &Path,
    key: &str,
) -> Option<String> {
    let output = cli
        .run(repo_root, &["config", "--get", key], &[], 64 * 1024, None)
        .ok()?;
    if output.exit_code != Some(0) {
        return None;
    }
    let trimmed = output.stdout_lossy().trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Parses `git status --porcelain=v2 --branch -z` output into branch metadata and typed file entries.
pub(crate) fn parse_status_porcelain_v2(stdout: &str) -> ParsedPorcelainStatus {
    let records: Vec<&str> = stdout.split('\0').filter(|r| !r.is_empty()).collect();
    let mut parsed = ParsedPorcelainStatus::default();
    let mut index = 0usize;

    while index < records.len() {
        let record = records[index];
        index += 1;

        if record.starts_with("# ") {
            apply_porcelain_branch_header(&mut parsed, record);
            continue;
        }
        if let Some(entry) = parse_porcelain_file_record(record, &records, &mut index) {
            parsed.entries.push(entry);
        }
    }

    parsed
}

/// Applies one `# branch.*` porcelain v2 header line onto `parsed`.
fn apply_porcelain_branch_header(parsed: &mut ParsedPorcelainStatus, record: &str) {
    if let Some(oid) = record.strip_prefix("# branch.oid ") {
        let trimmed = oid.trim();
        if trimmed != "(initial)" && !trimmed.is_empty() {
            parsed.head_oid = Some(trimmed.to_string());
        }
        return;
    }
    if let Some(head) = record.strip_prefix("# branch.head ") {
        let trimmed = head.trim();
        if trimmed == "(detached)" {
            parsed.branch_name = None;
            parsed.detached_head = true;
        } else if !trimmed.is_empty() {
            parsed.branch_name = Some(trimmed.to_string());
            parsed.detached_head = false;
        }
        return;
    }
    if let Some(upstream) = record.strip_prefix("# branch.upstream ") {
        let trimmed = upstream.trim();
        if !trimmed.is_empty() {
            parsed.upstream_branch = Some(trimmed.to_string());
        }
        return;
    }
    if let Some(ab) = record.strip_prefix("# branch.ab ") {
        let mut parts = ab.split_whitespace();
        if let Some(ahead_raw) = parts.next()
            && let Some(ahead_digits) = ahead_raw.strip_prefix('+')
            && let Ok(ahead) = ahead_digits.parse::<u32>()
        {
            parsed.ahead_count = ahead;
        }
        if let Some(behind_raw) = parts.next()
            && let Some(behind_digits) = behind_raw.strip_prefix('-')
            && let Ok(behind) = behind_digits.parse::<u32>()
        {
            parsed.behind_count = behind;
        }
    }
}

/// Parses one non-header porcelain v2 file record (`?`, `1`, `2`, or `u`), consuming rename source records.
fn parse_porcelain_file_record(
    record: &str,
    records: &[&str],
    index: &mut usize,
) -> Option<PorcelainEntry> {
    if let Some(path) = record.strip_prefix("? ") {
        return Some(PorcelainEntry {
            path: normalize_git_posix_path(path),
            original_path: None,
            x: '.',
            y: '?',
            is_untracked: true,
            is_conflicted: false,
        });
    }
    if let Some(rest) = record.strip_prefix("1 ") {
        let (x, y, path) = parse_porcelain_entry(rest, 6)?;
        return Some(PorcelainEntry {
            path: normalize_git_posix_path(path),
            original_path: None,
            x,
            y,
            is_untracked: false,
            is_conflicted: false,
        });
    }
    if let Some(rest) = record.strip_prefix("2 ") {
        let original_path = records.get(*index).copied().map(normalize_git_posix_path);
        if original_path.is_some() {
            *index += 1;
        }
        let (x, y, path) = parse_porcelain_entry(rest, 7)?;
        return Some(PorcelainEntry {
            path: normalize_git_posix_path(path),
            original_path,
            x,
            y,
            is_untracked: false,
            is_conflicted: false,
        });
    }
    if let Some(rest) = record.strip_prefix("u ") {
        let (x, y, path) = parse_porcelain_entry(rest, 8)?;
        return Some(PorcelainEntry {
            path: normalize_git_posix_path(path),
            original_path: None,
            x,
            y,
            is_untracked: false,
            is_conflicted: true,
        });
    }
    None
}

/// Parses porcelain v2 record fields (`<XY> <skipped fields...> <path>`) with `skip_fields` intermediate columns.
fn parse_porcelain_entry(rest: &str, skip_fields: usize) -> Option<(char, char, &str)> {
    let mut parts = rest.splitn(skip_fields + 2, ' ');
    let xy = parts.next()?;
    let mut chars = xy.chars();
    let x = chars.next()?;
    let y = chars.next()?;
    for _ in 0..skip_fields {
        parts.next()?;
    }
    let path = parts.next()?;
    Some((x, y, path))
}

/// Maps a single porcelain v2 index or worktree status character into `GitChangeKind`.
pub(super) fn status_char_to_kind(code: char) -> GitChangeKind {
    match code {
        'A' => GitChangeKind::Added,
        'D' => GitChangeKind::Deleted,
        'R' | 'C' => GitChangeKind::Renamed,
        '?' => GitChangeKind::Untracked,
        _ => GitChangeKind::Modified,
    }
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

/// Counts lines in an untracked file with a 1 MiB streaming cap, returning `(lines, is_binary)`.
fn count_untracked_file_lines(path: &Path) -> (u64, bool) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return (0, false);
    };
    if !metadata.file_type().is_file() || metadata.len() as usize > UNTRACKED_LINE_COUNT_MAX_BYTES {
        return (0, false);
    }
    let Ok(mut file) = File::open(path) else {
        return (0, false);
    };
    let mut buf = [0u8; 8192];
    let mut total_bytes = 0usize;
    let mut newlines = 0u64;
    let mut last_byte = b'\n';
    loop {
        let remaining = UNTRACKED_LINE_COUNT_MAX_BYTES + 1 - total_bytes;
        let to_read = buf.len().min(remaining);
        match file.read(&mut buf[..to_read]) {
            Ok(0) => {
                let lines = if total_bytes == 0 {
                    0
                } else if last_byte == b'\n' {
                    newlines
                } else {
                    newlines + 1
                };
                return (lines, false);
            }
            Ok(n) => {
                total_bytes += n;
                if total_bytes > UNTRACKED_LINE_COUNT_MAX_BYTES {
                    return (0, false);
                }
                for &byte in &buf[..n] {
                    if byte == 0 {
                        return (0, true);
                    }
                    if byte == b'\n' {
                        newlines += 1;
                    }
                }
                last_byte = buf[n - 1];
            }
            Err(_) => return (0, false),
        }
    }
}
