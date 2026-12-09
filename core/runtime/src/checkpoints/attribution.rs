//! Turn-level change attribution between `before` and `after` checkpoint snapshots,
//! raw/numstat diff parsing, and `HEAD` reflog filtering (up to 512 entries) to exclude
//! upstream commits imported by `git pull`, `rebase`, or `checkout`.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

use crate::{
    RuntimeError,
    error::GitError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli},
};

use super::{
    git_exec::{CheckpointGitCall, CheckpointGitRunner},
    types::{
        CHECKPOINT_GIT_OP_TIMEOUT_MS, CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT, CheckpointFileChangeKind,
        CheckpointFileSummary, MAX_CHECKPOINT_FILES_SUMMARY,
    },
};

/// Zero OID emitted by `git diff --raw` when a path is absent on one side of the comparison.
const ZERO_OID_PREFIX: &str = "0000000000000000000000000000000000000000";

/// Inputs describing the `before..after` checkpoint commits and optional `HEAD` metadata for attribution.
pub(crate) struct TurnChangesInput<'a> {
    pub cwd: &'a Path,
    pub before_commit: &'a str,
    pub after_commit: &'a str,
    pub before_head: Option<&'a str>,
    pub after_head: Option<&'a str>,
    pub before_captured_at_secs: Option<i64>,
}

/// Computed attribution summary for one turn between its `before` and `after` snapshots.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComputedTurnChanges {
    pub files: Vec<CheckpointFileSummary>,
    pub all_paths: Vec<String>,
    pub total_files: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub files_truncated: bool,
}

/// Intermediate file entry parsed from `git diff --raw -z --find-renames`.
#[derive(Clone, Debug)]
struct RawDiffEntry {
    path: String,
    old_path: Option<String>,
    kind: CheckpointFileChangeKind,
    before_blob: Option<String>,
    after_blob: Option<String>,
}

/// Intermediate line-stat entry parsed from `git diff --numstat -z --find-renames`.
#[derive(Clone, Copy, Debug, Default)]
struct NumstatCounts {
    additions: u32,
    deletions: u32,
    is_binary: bool,
}

/// One parsed entry from `git log --walk-reflogs HEAD`.
struct ReflogEntry {
    commit: String,
    subject: String,
}

/// Executes `git diff` with `--raw -z` or `--numstat -z` and returns its decoded stdout.
fn run_turn_diff_summary(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    mode_args: &[&str],
    before_commit: &str,
    after_commit: &str,
    timeout: Duration,
) -> Result<String, RuntimeError> {
    let mut args = vec![
        "-c",
        "diff.relative=false",
        "diff",
        "-z",
        "--find-renames",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
    ];
    args.extend_from_slice(mode_args);
    args.push(before_commit);
    args.push(after_commit);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &args,
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(out.stdout_lossy())
}

/// Computes the complete unbounded list of attributed `CheckpointFileSummary` entries between
/// `before_commit` and `after_commit`, preserving `old_path`, `kind`, and line stats past the 500-item DB cap.
pub(crate) fn compute_unbounded_turn_files(
    cli: &GitCli,
    input: &TurnChangesInput<'_>,
) -> Result<Vec<CheckpointFileSummary>, RuntimeError> {
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let raw_text = run_turn_diff_summary(
        &runner,
        input.cwd,
        &["--raw", "--no-abbrev"],
        input.before_commit,
        input.after_commit,
        timeout,
    )?;
    let numstat_text = run_turn_diff_summary(
        &runner,
        input.cwd,
        &["--numstat"],
        input.before_commit,
        input.after_commit,
        timeout,
    )?;

    let raw_entries = parse_raw_diff_entries(&raw_text);
    let numstats = parse_numstat_entries(&numstat_text);

    let authored = match (input.before_head, input.after_head) {
        (Some(start_head), Some(end_head)) if start_head != end_head => {
            list_authored_paths(&runner, input, start_head, end_head, timeout)
        }
        _ => None,
    };

    let mut all_files = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        if let Some(ref allowed) = authored {
            let matches_path = allowed.contains(&entry.path);
            let matches_old = entry
                .old_path
                .as_ref()
                .is_some_and(|old| allowed.contains(old));
            if !matches_path && !matches_old {
                continue;
            }
        }
        let stat = numstats.get(&entry.path).copied().unwrap_or_default();
        all_files.push(CheckpointFileSummary {
            path: entry.path,
            old_path: entry.old_path,
            kind: entry.kind,
            additions: stat.additions,
            deletions: stat.deletions,
            is_binary: stat.is_binary,
            before_blob: entry.before_blob,
            after_blob: entry.after_blob,
        });
    }
    Ok(all_files)
}

/// Computes attributed per-file changes (truncated to `MAX_CHECKPOINT_FILES_SUMMARY` for DB persistence)
/// alongside complete aggregate totals between `before_commit` and `after_commit`.
pub(crate) fn compute_turn_changes(
    cli: &GitCli,
    input: &TurnChangesInput<'_>,
) -> Result<ComputedTurnChanges, RuntimeError> {
    let mut all_files = compute_unbounded_turn_files(cli, input)?;
    let total_files = all_files.len() as u32;
    let total_additions = all_files
        .iter()
        .fold(0u32, |acc, f| acc.saturating_add(f.additions));
    let total_deletions = all_files
        .iter()
        .fold(0u32, |acc, f| acc.saturating_add(f.deletions));
    let all_paths = all_files.iter().map(|f| f.path.clone()).collect();
    let files_truncated = all_files.len() > MAX_CHECKPOINT_FILES_SUMMARY;
    if files_truncated {
        all_files.truncate(MAX_CHECKPOINT_FILES_SUMMARY);
    }

    Ok(ComputedTurnChanges {
        files: all_files,
        all_paths,
        total_files,
        total_additions,
        total_deletions,
        files_truncated,
    })
}

/// Parses NUL-delimited `git diff --raw -z --find-renames --no-abbrev` records.
fn parse_raw_diff_entries(raw: &str) -> Vec<RawDiffEntry> {
    let fields: Vec<&str> = raw.split('\0').collect();
    let mut entries = Vec::new();
    let mut idx = 0;

    while idx < fields.len() {
        let header = fields[idx];
        idx += 1;
        let Some(rest) = header.strip_prefix(':') else {
            continue;
        };
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let status_code = parts[4].chars().next().unwrap_or('M');
        let before_blob = non_zero_oid(parts[2]);
        let after_blob = non_zero_oid(parts[3]);

        if matches!(status_code, 'R' | 'C') {
            if idx + 1 >= fields.len() {
                break;
            }
            let old_path = fields[idx].to_string();
            let new_path = fields[idx + 1].to_string();
            idx += 2;
            entries.push(RawDiffEntry {
                path: new_path,
                old_path: Some(old_path),
                kind: if status_code == 'R' {
                    CheckpointFileChangeKind::Renamed
                } else {
                    CheckpointFileChangeKind::Added
                },
                before_blob,
                after_blob,
            });
        } else {
            if idx >= fields.len() {
                break;
            }
            let path = fields[idx].to_string();
            idx += 1;
            let kind = match status_code {
                'A' => CheckpointFileChangeKind::Added,
                'D' => CheckpointFileChangeKind::Deleted,
                _ => CheckpointFileChangeKind::Modified,
            };
            entries.push(RawDiffEntry {
                path,
                old_path: None,
                kind,
                before_blob,
                after_blob,
            });
        }
    }
    entries
}

/// Converts a non-zero Git OID string into `Some(oid)`, mapping all-zero OIDs to `None`.
fn non_zero_oid(oid: &str) -> Option<String> {
    if oid.is_empty() || oid.starts_with(ZERO_OID_PREFIX) || oid.bytes().all(|b| b == b'0') {
        None
    } else {
        Some(oid.to_string())
    }
}

/// Parses NUL-delimited `git diff --numstat -z --find-renames` records keyed by destination path.
fn parse_numstat_entries(raw: &str) -> HashMap<String, NumstatCounts> {
    let fields: Vec<&str> = raw.split('\0').collect();
    let mut map = HashMap::new();
    let mut idx = 0;

    while idx < fields.len() {
        let field = fields[idx];
        idx += 1;
        if field.is_empty() {
            continue;
        }
        let mut tab_parts = field.splitn(3, '\t');
        let added_raw = tab_parts.next().unwrap_or("");
        let deleted_raw = tab_parts.next().unwrap_or("");
        let path_part = tab_parts.next().unwrap_or("");

        let is_binary = added_raw == "-" || deleted_raw == "-";
        let additions = added_raw.parse::<u32>().unwrap_or(0);
        let deletions = deleted_raw.parse::<u32>().unwrap_or(0);

        // Renamed entries in `--numstat -z` emit `<add>\t<del>\t\0<old_path>\0<new_path>\0`.
        let final_path = if path_part.is_empty() {
            if idx + 1 >= fields.len() {
                break;
            }
            let new_path = fields[idx + 1];
            idx += 2;
            new_path.to_string()
        } else {
            path_part.to_string()
        };

        if !final_path.is_empty() {
            map.insert(
                final_path,
                NumstatCounts {
                    additions,
                    deletions,
                    is_binary,
                },
            );
        }
    }
    map
}

/// Computes the set of repo-relative paths authored locally during a turn where `HEAD` moved
/// based on repository reflogs, returning `None` if reflogs are unreadable.
fn list_authored_paths(
    runner: &CheckpointGitRunner<'_>,
    input: &TurnChangesInput<'_>,
    start_head: &str,
    end_head: &str,
    timeout: Duration,
) -> Option<HashSet<String>> {
    let reflog_entries = read_head_reflog_entries(runner, input.cwd, timeout)?;
    // Locate the reflog trail connecting `end_head` back to `start_head`; fall back if unavailable.
    let start_idx = reflog_entries
        .iter()
        .position(|entry| entry.commit == start_head)?;

    let mut authored = HashSet::new();
    // Working-tree edits relative to `HEAD` at turn start and turn end are always local work.
    authored.extend(list_diff_paths(
        runner,
        input.cwd,
        start_head,
        input.before_commit,
        timeout,
    ));
    authored.extend(list_diff_paths(
        runner,
        input.cwd,
        end_head,
        input.after_commit,
        timeout,
    ));

    let mut local_commits = Vec::new();
    let mut saw_ref_move = false;
    for entry in &reflog_entries[..start_idx] {
        if is_ref_move_reflog_subject(&entry.subject) {
            saw_ref_move = true;
        } else {
            local_commits.push(entry.commit.clone());
        }
    }

    let imported_commits = if saw_ref_move && let Some(captured_at) = input.before_captured_at_secs
    {
        list_fetched_remote_commits(
            runner,
            input.cwd,
            start_head,
            end_head,
            captured_at,
            timeout,
        )
    } else {
        HashSet::new()
    };

    let own_commits: Vec<String> = local_commits
        .into_iter()
        .filter(|oid| !imported_commits.contains(oid))
        .collect();

    if !own_commits.is_empty() {
        authored.extend(list_commit_authored_paths(
            runner,
            input.cwd,
            &own_commits,
            timeout,
        ));
    }

    Some(authored)
}

/// Reads up to `CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT` (512) newest `HEAD` reflog entries.
fn read_head_reflog_entries(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    timeout: Duration,
) -> Option<Vec<ReflogEntry>> {
    let limit = CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT.to_string();
    let args = vec![
        "-c".to_string(),
        "log.showSignature=false".to_string(),
        "log".to_string(),
        "--walk-reflogs".to_string(),
        "-n".to_string(),
        limit,
        "--format=%H %gs".to_string(),
        "HEAD".to_string(),
        "--".to_string(),
    ];
    let out = runner
        .run_owned(
            cwd,
            &args,
            None,
            &[],
            timeout,
            DEFAULT_GIT_METADATA_MAX_BYTES,
        )
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let entries = out
        .stdout_lossy()
        .lines()
        .filter_map(|line| {
            let (commit, subject) = line.split_once(' ').unwrap_or((line, ""));
            (!commit.is_empty()).then(|| ReflogEntry {
                commit: commit.to_string(),
                subject: subject.to_string(),
            })
        })
        .collect();
    Some(entries)
}

/// Classifies reflog subjects that merely move `HEAD` onto an existing commit.
pub(crate) fn is_ref_move_reflog_subject(subject: &str) -> bool {
    let trimmed = subject.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    for prefix in [
        "checkout:",
        "checkout ",
        "reset:",
        "reset ",
        "branch:",
        "branch ",
        "clone:",
        "fetch ",
    ] {
        if lower.starts_with(prefix) {
            return true;
        }
    }
    if lower.contains("(start): ")
        || lower.contains("(finish): ")
        || lower.contains("(abort): ")
        || lower.contains("(reset): ")
    {
        return true;
    }
    if (lower.starts_with("merge")
        || lower.starts_with("pull")
        || lower.starts_with("rebase")
        || lower.starts_with("cherry-pick"))
        && lower.ends_with(": fast-forward")
    {
        return true;
    }
    false
}

/// Lists repo-relative file paths changed between two commit OIDs.
fn list_diff_paths(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    from_rev: &str,
    to_rev: &str,
    timeout: Duration,
) -> Vec<String> {
    let Ok(out) = runner.run(CheckpointGitCall {
        cwd,
        args: &[
            "-c",
            "diff.relative=false",
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            from_rev,
            to_rev,
        ],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    }) else {
        return Vec::new();
    };
    if !out.succeeded() {
        return Vec::new();
    }
    out.stdout_lossy()
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Lists file paths modified by locally created commits (using `--diff-merges=remerge` for merges).
fn list_commit_authored_paths(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commits: &[String],
    timeout: Duration,
) -> Vec<String> {
    let mut stdin_buf = String::with_capacity(commits.len() * 42);
    for oid in commits {
        stdin_buf.push_str(oid);
        stdin_buf.push('\n');
    }
    let Ok(res) = runner.run(CheckpointGitCall {
        cwd,
        args: &[
            "-c",
            "diff.relative=false",
            "-c",
            "log.showSignature=false",
            "log",
            "--no-walk=unsorted",
            "--stdin",
            "--format=",
            "--diff-merges=remerge",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
        ],
        stdin: Some(stdin_buf.as_bytes()),
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    }) else {
        return Vec::new();
    };
    if !res.succeeded() {
        return Vec::new();
    }
    res.stdout_lossy()
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Lists commits in `start_head..end_head` delivered by a remote fetch since `captured_at`.
fn list_fetched_remote_commits(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    start_head: &str,
    end_head: &str,
    captured_at: i64,
    timeout: Duration,
) -> HashSet<String> {
    let range = format!("{start_head}..{end_head}");
    let Ok(rev_out) = runner.run(CheckpointGitCall {
        cwd,
        args: &["rev-list", &range],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    }) else {
        return HashSet::new();
    };
    if !rev_out.succeeded() {
        return HashSet::new();
    }
    let candidates: HashSet<String> = rev_out
        .stdout_lossy()
        .lines()
        .filter(|l| !l.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if candidates.is_empty() {
        return HashSet::new();
    }

    let args = vec![
        "-c".to_string(),
        "log.showSignature=false".to_string(),
        "log".to_string(),
        "--walk-reflogs".to_string(),
        "--remotes".to_string(),
        format!("--max-age={captured_at}"),
        "--format=%H %gs".to_string(),
    ];
    let Ok(remote_log) = runner.run_owned(
        cwd,
        &args,
        None,
        &[],
        timeout,
        DEFAULT_GIT_METADATA_MAX_BYTES,
    ) else {
        return HashSet::new();
    };
    if !remote_log.succeeded() {
        return HashSet::new();
    }
    let fetched_tips: Vec<String> = remote_log
        .stdout_lossy()
        .lines()
        .filter_map(|line| {
            let (oid, subj) = line.split_once(' ').unwrap_or((line, ""));
            (!oid.is_empty() && subj != "update by push").then(|| oid.to_string())
        })
        .collect();
    if fetched_tips.is_empty() {
        return HashSet::new();
    }

    let mut stdin = String::new();
    for tip in &fetched_tips {
        stdin.push_str(tip);
        stdin.push('\n');
    }
    stdin.push('^');
    stdin.push_str(start_head);
    stdin.push('\n');

    let Ok(fetched_out) = runner.run(CheckpointGitCall {
        cwd,
        args: &["rev-list", "--stdin"],
        stdin: Some(stdin.as_bytes()),
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    }) else {
        return HashSet::new();
    };
    if !fetched_out.succeeded() {
        return HashSet::new();
    }
    fetched_out
        .stdout_lossy()
        .lines()
        .filter(|oid| candidates.contains(*oid))
        .map(ToOwned::to_owned)
        .collect()
}
