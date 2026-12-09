//! Reusable scratch Git capture index cache living under `<gitCommonDir>/pamu-checkpoint-indexes`.
//! Preserves file stat metadata across captures so `git add -A` avoids rehashing unchanged files,
//! validates conversion config and `.gitattributes` fingerprints, and enforces LRU (16/repo) and 14-day TTL bounds.

use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::{git::cli::DEFAULT_GIT_METADATA_MAX_BYTES, workspace::normalize_identity_key};

use super::{
    git_exec::{CheckpointGitCall, CheckpointGitRunner, index_isolation_args},
    types::{CAPTURE_INDEX_IDLE_TTL_MS, MAX_CAPTURE_INDEXES_PER_REPO},
};

/// Subdirectory inside `gitCommonDir` storing reusable Pamu checkpoint scratch indexes.
pub(crate) const CAPTURE_INDEX_DIR_NAME: &str = "pamu-checkpoint-indexes";

/// Metadata persisted beside a reusable scratch index to detect scope, path, or conversion drift.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureIndexMeta {
    scope: String,
    cwd: String,
    tree: String,
    fingerprint: String,
    last_used_at_ms: u64,
}

/// Capacity and expiration policy governing per-repository scratch capture index retention.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CaptureIndexPolicy {
    pub max_indexes: usize,
    pub idle_ttl_ms: u64,
}

impl Default for CaptureIndexPolicy {
    /// Returns the production retention bounds (16 indexes per repository, 14-day idle TTL).
    fn default() -> Self {
        Self {
            max_indexes: MAX_CAPTURE_INDEXES_PER_REPO,
            idle_ttl_ms: CAPTURE_INDEX_IDLE_TTL_MS,
        }
    }
}

/// Resolved cache directory coordinates for one `(scope, execution_root)` capture slot.
#[derive(Clone, Debug)]
pub(crate) struct CaptureIndexLocation {
    pub scope: String,
    pub cwd: String,
    pub directory: PathBuf,
}

/// Inputs required to claim a previously saved scratch index and reconcile it against live `HEAD`.
pub(crate) struct ClaimCaptureIndexInput<'a> {
    pub location: &'a CaptureIndexLocation,
    pub fingerprint: &'a str,
    pub repo_root: &'a Path,
    pub prefix: &'a str,
    pub head_oid: &'a str,
    pub index_file: &'a Path,
    pub commit_env: &'a [(&'a str, &'a str)],
    pub timeout: Duration,
}

/// Computes a deterministic 16-hex-character FNV-1a 64-bit hash for cache directory naming.
fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Returns the deterministic directory prefix shared by all capture indexes belonging to `scope`.
pub(crate) fn scope_directory_prefix(scope: &str) -> String {
    format!("{}-", fnv1a_hex(scope))
}

/// Returns the root cache directory `<gitCommonDir>/pamu-checkpoint-indexes`.
pub(crate) fn store_root(git_common_dir: &Path) -> PathBuf {
    git_common_dir.join(CAPTURE_INDEX_DIR_NAME)
}

/// Computes the deterministic cache slot location for `(git_common_dir, scope, cwd)`.
pub(crate) fn locate_capture_index(
    git_common_dir: &Path,
    scope: &str,
    cwd: &Path,
) -> CaptureIndexLocation {
    let cwd_str = cwd.to_string_lossy().into_owned();
    let dir_name = format!("{}{}", scope_directory_prefix(scope), fnv1a_hex(&cwd_str));
    CaptureIndexLocation {
        scope: scope.to_string(),
        cwd: cwd_str,
        directory: store_root(git_common_dir).join(dir_name),
    }
}

/// Extracts the last effective value for `key` from `git config --null --get-regexp` output.
pub(crate) fn last_config_value<'a>(stdout: &'a str, key: &str) -> Option<Option<&'a str>> {
    let mut found = None;
    for record in stdout.split('\0') {
        if record.is_empty() {
            continue;
        }
        match record.split_once('\n') {
            Some((name, value)) if name == key => found = Some(Some(value)),
            None if record == key => found = Some(None),
            _ => {}
        }
    }
    found
}

/// Evaluates Git's boolean config semantics (`true`/`yes`/`on`, non-zero integers, or valueless key).
pub(crate) fn git_bool(value: Option<&str>) -> bool {
    let Some(raw) = value else {
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("true")
        || trimmed.eq_ignore_ascii_case("yes")
        || trimmed.eq_ignore_ascii_case("on")
    {
        return true;
    }
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("false")
        || trimmed.eq_ignore_ascii_case("no")
        || trimmed.eq_ignore_ascii_case("off")
    {
        return false;
    }
    let without_unit = trimmed
        .strip_suffix(['k', 'K', 'm', 'M', 'g', 'G'])
        .unwrap_or(trimmed);
    let parsed = if let Some(hex) = without_unit
        .strip_prefix("0x")
        .or_else(|| without_unit.strip_prefix("0X"))
    {
        i64::from_str_radix(hex, 16).ok()
    } else {
        without_unit.parse::<i64>().ok()
    };
    parsed.is_some_and(|n| n != 0)
}

/// Computes a conversion-config and `.gitattributes` stat fingerprint used to invalidate stale indexes.
pub(crate) fn compute_fingerprint(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    config_blob: &str,
    git_common_dir: &Path,
    repo_root: &Path,
    prefix: &str,
    timeout: Duration,
) -> String {
    let global_attrs = resolve_global_attributes_path(runner, cwd, config_blob, timeout);
    let mut watched_files = vec![git_common_dir.join("info").join("attributes")];
    if let Some(global_path) = global_attrs {
        let candidate = PathBuf::from(global_path);
        watched_files.push(if candidate.is_absolute() {
            candidate
        } else {
            repo_root.join(candidate)
        });
    }
    watched_files.push(repo_root.join(".gitattributes"));
    let mut rel = PathBuf::new();
    for component in prefix.split('/').filter(|part| !part.is_empty()) {
        rel.push(component);
        watched_files.push(repo_root.join(&rel).join(".gitattributes"));
    }

    let mut out = String::from(config_blob);
    for file in watched_files {
        out.push('\0');
        out.push_str(&stat_signature(&file));
    }
    out
}

/// Claims a cached scratch index into `index_file` and reconciles any drift relative to live `HEAD`.
/// Returns the previously cached tree OID on hit, or `None` if the caller must rebuild from `HEAD`.
pub(crate) fn claim_capture_index(
    runner: &CheckpointGitRunner<'_>,
    input: &ClaimCaptureIndexInput<'_>,
) -> Option<String> {
    let meta_path = input.location.directory.join("meta.json");
    let raw = fs::read_to_string(&meta_path).ok()?;
    // Remove meta before mutating the index so a crash or mid-capture failure never trusts a partial index.
    let _ = fs::remove_file(&meta_path);
    let meta: CaptureIndexMeta = serde_json::from_str(&raw).ok()?;
    let cached_index = input
        .location
        .directory
        .join(format!("index.{}", meta.tree));
    fs::rename(&cached_index, input.index_file).ok()?;

    if meta.scope != input.location.scope
        || meta.cwd != input.location.cwd
        || meta.fingerprint != input.fingerprint
    {
        return None;
    }

    let diff_out = runner
        .run(CheckpointGitCall {
            cwd: input.repo_root,
            args: &[
                "diff-tree",
                "-r",
                "-z",
                "--raw",
                "--no-abbrev",
                "--no-renames",
                &meta.tree,
                input.head_oid,
            ],
            stdin: None,
            extra_env: &[],
            timeout: input.timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
        })
        .ok()?;
    if !diff_out.succeeded() {
        return None;
    }

    let (updates, kept_oids) = collect_index_reconcile_updates(
        runner,
        input.repo_root,
        input.prefix,
        &diff_out.stdout_lossy(),
        input.timeout,
    )?;

    if !kept_oids.is_empty()
        && !verify_blobs_present(runner, input.repo_root, &kept_oids, input.timeout)
    {
        return None;
    }

    if !updates.is_empty() {
        let mut args: Vec<&str> = index_isolation_args().to_vec();
        args.extend(["update-index", "-z", "--index-info"]);
        let mut stdin_buf = Vec::new();
        for update in &updates {
            stdin_buf.extend_from_slice(update.as_bytes());
            stdin_buf.push(0);
        }
        let updated = runner
            .run(CheckpointGitCall {
                cwd: input.repo_root,
                args: &args,
                stdin: Some(&stdin_buf),
                extra_env: input.commit_env,
                timeout: input.timeout,
                max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            })
            .ok()?;
        if !updated.succeeded() {
            return None;
        }
    }

    Some(meta.tree)
}

/// Checks whether any `.gitattributes` file changed between `previous_tree` and `current_tree`.
pub(crate) fn attributes_changed(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    previous_tree: &str,
    current_tree: &str,
    commit_env: &[(&str, &str)],
    timeout: Duration,
) -> bool {
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &[
            "diff-tree",
            "-r",
            "-z",
            "--name-only",
            "--no-renames",
            previous_tree,
            current_tree,
            "--",
            ":(top,glob)**/.gitattributes",
        ],
        stdin: None,
        extra_env: commit_env,
        timeout,
        max_stdout_bytes: 4_096,
    });
    matches!(out, Ok(result) if !result.stdout.is_empty())
}

/// Persists a published capture's scratch index atomically and sweeps stale/excess sibling indexes.
pub(crate) fn save_capture_index(
    location: &CaptureIndexLocation,
    kept_index_path: &Path,
    tree_oid: &str,
    fingerprint: &str,
    now_ms: u64,
    policy: CaptureIndexPolicy,
) {
    let result = (|| -> std::io::Result<()> {
        fs::create_dir_all(&location.directory)?;
        let index_name = format!("index.{tree_oid}");
        let dest_index = location.directory.join(&index_name);
        if dest_index.exists() {
            let _ = fs::remove_file(&dest_index);
        }
        fs::rename(kept_index_path, &dest_index)?;

        let meta = CaptureIndexMeta {
            scope: location.scope.clone(),
            cwd: location.cwd.clone(),
            tree: tree_oid.to_string(),
            fingerprint: fingerprint.to_string(),
            last_used_at_ms: now_ms,
        };
        let meta_bytes = serde_json::to_vec(&meta).map_err(std::io::Error::other)?;
        let meta_path = location.directory.join("meta.json");
        let tmp_meta = location.directory.join("meta.json.tmp");
        fs::write(&tmp_meta, meta_bytes)?;
        if meta_path.exists() {
            let _ = fs::remove_file(&meta_path);
        }
        fs::rename(&tmp_meta, &meta_path)?;

        // Remove older `index.*` files left in the same slot directory.
        if let Ok(entries) = fs::read_dir(&location.directory) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with("index.") && name_str != index_name {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }

        if let Some(root) = location.directory.parent() {
            sweep_capture_index_root(root, &location.directory, now_ms, policy);
        }
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(kept_index_path);
    }
}

/// Removes every cached scratch index directory belonging to any scope in `scopes`.
pub(crate) fn remove_capture_indexes_for_scopes(git_common_dir: &Path, scopes: &[String]) {
    if scopes.is_empty() {
        return;
    }
    let root = store_root(git_common_dir);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let prefixes: Vec<String> = scopes.iter().map(|s| scope_directory_prefix(s)).collect();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if prefixes.iter().any(|prefix| name_str.starts_with(prefix)) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// Removes every cached scratch index directory targeting `cwd` (matched by suffix or `meta.json`).
pub(crate) fn remove_capture_indexes_for_cwd(git_common_dir: &Path, cwd: &Path) {
    let root = store_root(git_common_dir);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let cwd_str = cwd.to_string_lossy();
    let cwd_suffix = format!("-{}", fnv1a_hex(&cwd_str));
    let target_key = normalize_identity_key(&cwd_str);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let matches_suffix = name_str.ends_with(&cwd_suffix);
        let matches_meta = !matches_suffix
            && fs::read_to_string(path.join("meta.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<CaptureIndexMeta>(&raw).ok())
                .is_some_and(|meta| normalize_identity_key(&meta.cwd) == target_key);
        if matches_suffix || matches_meta {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Evicts sibling capture index directories exceeding `policy.max_indexes` (LRU) or `policy.idle_ttl_ms`.
fn sweep_capture_index_root(root: &Path, keep_dir: &Path, now_ms: u64, policy: CaptureIndexPolicy) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut others: Vec<(PathBuf, u64)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep_dir || !path.is_dir() {
            continue;
        }
        let last_used = read_slot_timestamp_ms(&path);
        others.push((path, last_used));
    }
    // Sort most-recently-used first; keep at most `max_indexes - 1` siblings alongside `keep_dir`.
    others.sort_by_key(|entry| std::cmp::Reverse(entry.1));
    let max_siblings = policy.max_indexes.saturating_sub(1);
    for (idx, (path, last_used)) in others.into_iter().enumerate() {
        let expired = now_ms.saturating_sub(last_used) > policy.idle_ttl_ms;
        if idx >= max_siblings || expired {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Reads the last-used epoch millisecond timestamp for a cached index slot from `meta.json` or mtime.
fn read_slot_timestamp_ms(dir: &Path) -> u64 {
    if let Ok(raw) = fs::read_to_string(dir.join("meta.json"))
        && let Ok(meta) = serde_json::from_str::<CaptureIndexMeta>(&raw)
    {
        return meta.last_used_at_ms;
    }
    fs::metadata(dir)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as u64)
        .unwrap_or(0)
}

/// Resolves the global Git attributes path configured via `core.attributesFile` or XDG/HOME defaults.
fn resolve_global_attributes_path(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    config_blob: &str,
    timeout: Duration,
) -> Option<String> {
    if last_config_value(config_blob, "core.attributesfile").is_some() {
        let out = runner
            .run(CheckpointGitCall {
                cwd,
                args: &["config", "--type=path", "--get", "core.attributesFile"],
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: 16 * 1024,
            })
            .ok()?;
        let trimmed = out
            .stdout_lossy()
            .trim_end_matches(['\r', '\n'])
            .to_string();
        return (!trimmed.is_empty()).then_some(trimmed);
    }
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return Some(
            PathBuf::from(xdg)
                .join("git")
                .join("attributes")
                .to_string_lossy()
                .into_owned(),
        );
    }
    env::var("HOME")
        .ok()
        .filter(|home| !home.is_empty())
        .map(|home| {
            PathBuf::from(home)
                .join(".config")
                .join("git")
                .join("attributes")
                .to_string_lossy()
                .into_owned()
        })
}

/// Returns a lightweight `mtime:size` stat signature for `path`, or `"-"` when missing.
fn stat_signature(path: &Path) -> String {
    let Ok(meta) = fs::metadata(path) else {
        return "-".to_string();
    };
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{mtime_ms}:{}", meta.len())
}

/// Computes `git update-index -z --index-info` records and retained blob OIDs to reconcile a claimed index.
fn collect_index_reconcile_updates(
    runner: &CheckpointGitRunner<'_>,
    repo_root: &Path,
    prefix: &str,
    raw_diff: &str,
    timeout: Duration,
) -> Option<(Vec<String>, HashSet<String>)> {
    let fields: Vec<&str> = raw_diff.split('\0').collect();
    let mut updates = Vec::new();
    let mut candidates: Vec<(String, String)> = Vec::new();
    let mut kept = HashSet::new();

    let mut idx = 0;
    while idx + 1 < fields.len() {
        let header = fields[idx].strip_prefix(':')?;
        let entry_path = fields[idx + 1];
        idx += 2;
        if entry_path.contains('\u{FFFD}') {
            return None;
        }
        let mut parts = header.split_whitespace();
        let old_mode = parts.next().unwrap_or("");
        let new_mode = parts.next().unwrap_or("");
        let old_oid = parts.next().unwrap_or("");
        let new_oid = parts.next().unwrap_or("");

        let in_scope = prefix.is_empty() || entry_path.starts_with(prefix);
        if !in_scope || old_mode == "000000" || (old_mode == "160000" && new_mode == "000000") {
            if new_mode == "000000" {
                updates.push(format!("0 {old_oid}\t{entry_path}"));
            } else {
                updates.push(format!("{new_mode} {new_oid}\t{entry_path}"));
            }
        } else if new_mode == "000000" {
            candidates.push((entry_path.to_string(), old_oid.to_string()));
        } else if old_mode != "160000" {
            kept.insert(old_oid.to_string());
        }
    }

    if !candidates.is_empty() {
        let ignored = check_ignored_candidates(runner, repo_root, &candidates, timeout)?;
        let nested_repos = find_nested_repo_ancestors(repo_root, &candidates);
        for (path, oid) in candidates {
            if ignored.contains(&path) || is_inside_any_dir(&path, &nested_repos) {
                updates.push(format!("0 {oid}\t{path}"));
            } else {
                kept.insert(oid);
            }
        }
    }

    Some((updates, kept))
}

/// Checks which candidate untracked paths are now ignored by `.gitignore`.
fn check_ignored_candidates(
    runner: &CheckpointGitRunner<'_>,
    repo_root: &Path,
    candidates: &[(String, String)],
    timeout: Duration,
) -> Option<HashSet<String>> {
    let mut stdin = Vec::new();
    for (path, _) in candidates {
        stdin.extend_from_slice(b"./");
        stdin.extend_from_slice(path.as_bytes());
        stdin.push(0);
    }
    let out = runner
        .run(CheckpointGitCall {
            cwd: repo_root,
            args: &["check-ignore", "--no-index", "-z", "--stdin"],
            stdin: Some(&stdin),
            extra_env: &[],
            timeout,
            max_stdout_bytes: stdin.len().max(4_096),
        })
        .ok()?;
    if !matches!(out.exit_code, Some(0) | Some(1)) || out.truncated {
        return None;
    }
    let ignored = out
        .stdout_lossy()
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.strip_prefix("./").unwrap_or(s).to_string())
        .collect();
    Some(ignored)
}

/// Collects ancestor directory paths of `candidates` that currently contain a `.git` entry.
fn find_nested_repo_ancestors(
    repo_root: &Path,
    candidates: &[(String, String)],
) -> HashSet<String> {
    let mut dirs = HashSet::new();
    for (path, _) in candidates {
        let mut slice = path.as_str();
        while let Some(pos) = slice.rfind('/') {
            slice = &slice[..pos];
            if !dirs.insert(slice.to_string()) {
                break;
            }
        }
    }
    dirs.into_iter()
        .filter(|dir| repo_root.join(dir).join(".git").exists())
        .collect()
}

/// Returns whether any ancestor directory of `path` is present in `dirs`.
fn is_inside_any_dir(path: &str, dirs: &HashSet<String>) -> bool {
    if dirs.is_empty() {
        return false;
    }
    let mut slice = path;
    while let Some(pos) = slice.rfind('/') {
        slice = &slice[..pos];
        if dirs.contains(slice) {
            return true;
        }
    }
    false
}

/// Verifies every retained blob OID still exists in the repository object store before trusting the index.
fn verify_blobs_present(
    runner: &CheckpointGitRunner<'_>,
    repo_root: &Path,
    oids: &HashSet<String>,
    timeout: Duration,
) -> bool {
    let mut stdin = String::with_capacity(oids.len() * 42);
    for oid in oids {
        stdin.push_str(oid);
        stdin.push('\n');
    }
    let Ok(out) = runner.run(CheckpointGitCall {
        cwd: repo_root,
        args: &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        stdin: Some(stdin.as_bytes()),
        extra_env: &[],
        timeout,
        max_stdout_bytes: (oids.len() * 128).max(4_096),
    }) else {
        return false;
    };
    if !out.succeeded() {
        return false;
    }
    let stdout_owned = out.stdout_lossy();
    let present: HashSet<&str> = stdout_owned.lines().collect();
    oids.iter()
        .all(|oid| present.contains(format!("{oid} blob").as_str()))
}

/// Returns current epoch milliseconds using `SystemTime`.
pub(crate) fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
