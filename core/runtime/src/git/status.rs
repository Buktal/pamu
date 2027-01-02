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
    diff::{NumstatEntry, read_diff_numstat},
    remote_status::{LocalRemoteStatus, collect_local_remote_status},
    types::{GitChangeEntry, GitChangeKind, GitStatusSnapshot, GitStatusSummary},
};

/// Maximum file size (1 MiB) scanned when counting lines for an untracked file during status refresh.
const UNTRACKED_LINE_COUNT_MAX_BYTES: usize = 1024 * 1024;

/// Maximum prepared merge/cherry-pick/revert message size (16 KiB) pre-filled into the commit dialog.
const MAX_PREPARED_COMMIT_MSG_BYTES: usize = 16 * 1024;

/// Maximum number of untracked files whose lines are counted per status refresh to keep large trees responsive.
const UNTRACKED_LINE_COUNT_MAX_FILES: usize = 512;

/// Maximum cumulative bytes (8 MiB) read across all untracked files during one status refresh.
const UNTRACKED_LINE_COUNT_MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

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

/// Tracks per-refresh file-count and cumulative read-byte caps for untracked line counting.
#[derive(Default)]
struct UntrackedLineBudget {
    files_counted: usize,
    bytes_read: usize,
    exhausted: bool,
}

impl UntrackedLineBudget {
    /// Counts lines in `path` if per-refresh file and cumulative byte budgets remain available.
    fn count_file(&mut self, path: &Path) -> (u64, bool) {
        let remaining = UNTRACKED_LINE_COUNT_MAX_TOTAL_BYTES.saturating_sub(self.bytes_read);
        if self.exhausted || self.files_counted >= UNTRACKED_LINE_COUNT_MAX_FILES || remaining == 0
        {
            self.exhausted = true;
            return (0, false);
        }
        self.files_counted += 1;
        let (lines, binary, bytes_read, exhausted) =
            count_untracked_file_lines_bounded(path, remaining);
        self.bytes_read = self.bytes_read.saturating_add(bytes_read);
        if exhausted || self.bytes_read >= UNTRACKED_LINE_COUNT_MAX_TOTAL_BYTES {
            self.exhausted = true;
        }
        (lines, binary)
    }
}

/// Builds one `GitChangeEntry` with `conflicted` and `untracked` derived consistently from `kind`.
fn make_change_entry(
    path: String,
    workspace_relative_path: Option<String>,
    original_path: Option<String>,
    kind: GitChangeKind,
    stat: NumstatEntry,
    staged: bool,
) -> GitChangeEntry {
    GitChangeEntry {
        path,
        workspace_relative_path,
        original_path,
        kind,
        additions: stat.additions,
        deletions: stat.deletions,
        is_binary: stat.is_binary,
        staged,
        conflicted: kind == GitChangeKind::Conflicted,
        untracked: kind == GitChangeKind::Untracked,
    }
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
    let mut untracked_budget = UntrackedLineBudget::default();
    let mut conflicted_count = 0usize;

    for entry in entries {
        let ws_rel = to_workspace_relative_path(&entry.path, repo.workspace_prefix.as_deref());
        if entry.is_conflicted {
            conflicted_count += 1;
            let stat = unstaged_stats.get(&entry.path).copied().unwrap_or_default();
            unstaged.push(make_change_entry(
                entry.path,
                ws_rel,
                entry.original_path,
                GitChangeKind::Conflicted,
                stat,
                false,
            ));
            continue;
        }
        if entry.is_untracked {
            let (additions, is_binary) =
                untracked_budget.count_file(&repo.repo_root.join(&entry.path));
            let stat = NumstatEntry {
                additions,
                deletions: 0,
                is_binary,
            };
            unstaged.push(make_change_entry(
                entry.path,
                ws_rel,
                None,
                GitChangeKind::Untracked,
                stat,
                false,
            ));
            continue;
        }
        if entry.x != '.' && entry.x != ' ' {
            let stat = staged_stats.get(&entry.path).copied().unwrap_or_default();
            staged.push(make_change_entry(
                entry.path.clone(),
                ws_rel.clone(),
                entry.original_path.clone(),
                status_char_to_kind(entry.x),
                stat,
                true,
            ));
        }
        if entry.y != '.' && entry.y != ' ' {
            let stat = unstaged_stats.get(&entry.path).copied().unwrap_or_default();
            let original_path = (entry.x == '.').then_some(entry.original_path).flatten();
            unstaged.push(make_change_entry(
                entry.path,
                ws_rel,
                original_path,
                status_char_to_kind(entry.y),
                stat,
                false,
            ));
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
    let run = |mode: &str| {
        cli.run(
            repo_root,
            &["status", "--porcelain=v2", "--branch", mode, "-z"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
    };
    let detailed = run("--untracked-files=all")?;
    if detailed.succeeded() {
        return Ok(detailed);
    }
    if detailed.truncated {
        let collapsed = run("--untracked-files=normal")?;
        return if collapsed.succeeded() {
            Ok(collapsed)
        } else {
            Err(map_git_command_error("git status", &collapsed))
        };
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

/// Counts lines in an untracked file under per-file (1 MiB) and remaining cumulative read-byte
/// budgets, returning `(lines, is_binary, bytes_read, budget_exhausted)`.
fn count_untracked_file_lines_bounded(
    path: &Path,
    remaining_total_bytes: usize,
) -> (u64, bool, usize, bool) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return (0, false, 0, false);
    };
    if !metadata.file_type().is_file() || metadata.len() as usize > UNTRACKED_LINE_COUNT_MAX_BYTES {
        return (0, false, 0, false);
    }
    if metadata.len() as usize > remaining_total_bytes {
        return (0, false, 0, true);
    }
    let Ok(mut file) = File::open(path) else {
        return (0, false, 0, false);
    };
    let max_file_read = UNTRACKED_LINE_COUNT_MAX_BYTES.min(remaining_total_bytes);
    let mut buf = [0u8; 8192];
    let mut total_bytes = 0usize;
    let mut newlines = 0u64;
    let mut last_byte = b'\n';
    loop {
        let remaining = max_file_read + 1 - total_bytes;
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
                return (lines, false, total_bytes, false);
            }
            Ok(n) => {
                total_bytes += n;
                if total_bytes > max_file_read {
                    let exceeded_cumulative = total_bytes > remaining_total_bytes;
                    return (0, false, total_bytes, exceeded_cumulative);
                }
                for &byte in &buf[..n] {
                    if byte == 0 {
                        return (0, true, total_bytes, false);
                    }
                    if byte == b'\n' {
                        newlines += 1;
                    }
                }
                last_byte = buf[n - 1];
            }
            Err(_) => return (0, false, total_bytes, false),
        }
    }
}
