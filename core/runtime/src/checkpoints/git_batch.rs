//! Batched `git cat-file --batch-check` and `git cat-file --batch` helpers for checkpoint
//! commit/ref verification, path existence checks, and raw Git tree parsing (SHA-1 and SHA-256).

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
    classify::{TreeEntry, commit_contains_path},
    git_capture::{TimedGitSpec, run_git_timed},
    worktree_apply::read_tree_entries_for_paths,
};

/// Maximum object specs per `git cat-file --batch-check` subprocess invocation.
const MAX_BATCH_CHECK_SPECS: usize = 2_048;

/// Maximum unique `(commit, parent_dir)` tree lookups per `git cat-file --batch` invocation.
const MAX_TREE_BATCH_REQUESTS: usize = 512;

/// One deduplicated `(commit, parent_dir)` tree lookup request with its wanted child filenames.
pub(super) struct TreeBatchRequest {
    pub commit: String,
    pub parent_dir: String,
    pub wanted_names: HashSet<String>,
}

/// Parsed header line from a `git cat-file --batch` response stream.
enum BatchHeader<'a> {
    Object {
        oid_byte_len: usize,
        obj_type: &'a str,
        size: usize,
    },
    Missing,
}

/// Queries Git object types for unique `specs` using chunked `git cat-file --batch-check=%(objecttype)` calls.
pub(super) fn batch_check_object_types(
    cli: &GitCli,
    repo_root: &Path,
    specs: &[String],
    timeout: Duration,
) -> Result<HashMap<String, Option<String>>, RuntimeError> {
    let mut results = HashMap::with_capacity(specs.len());
    let valid_specs: Vec<&String> = specs
        .iter()
        .filter(|spec| !spec.contains('\n') && !spec.contains('\r'))
        .collect();
    if valid_specs.is_empty() {
        return Ok(results);
    }

    for chunk in valid_specs.chunks(MAX_BATCH_CHECK_SPECS) {
        run_batch_check_chunk(cli, repo_root, chunk, timeout, &mut results)?;
    }
    Ok(results)
}

/// Runs one `cat-file --batch-check=%(objecttype)` chunk, halving on truncation and propagating errors.
fn run_batch_check_chunk(
    cli: &GitCli,
    repo_root: &Path,
    chunk: &[&String],
    timeout: Duration,
    results: &mut HashMap<String, Option<String>>,
) -> Result<(), RuntimeError> {
    if chunk.is_empty() {
        return Ok(());
    }
    let mut stdin = String::new();
    for spec in chunk {
        stdin.push_str(spec);
        stdin.push('\n');
    }
    let out = run_git_timed(
        cli,
        &["cat-file", "--batch-check=%(objecttype)"],
        TimedGitSpec {
            cwd: repo_root,
            stdin: Some(stdin.as_bytes()),
            extra_env: &[],
            timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            cancel: None,
        },
    )?;
    if out.truncated {
        if chunk.len() == 1 {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "git cat-file --batch-check output exceeded buffer limit for single object".into(),
            )));
        }
        let mid = chunk.len() / 2;
        run_batch_check_chunk(cli, repo_root, &chunk[..mid], timeout, results)?;
        return run_batch_check_chunk(cli, repo_root, &chunk[mid..], timeout, results);
    }
    if !out.succeeded() {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    let stdout = out.stdout_lossy();
    let lines: Vec<&str> = stdout.lines().collect();
    if lines.len() != chunk.len() {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            format!(
                "git cat-file --batch-check returned {} lines for {} specs",
                lines.len(),
                chunk.len()
            ),
        )));
    }
    for (spec, line) in chunk.iter().zip(lines) {
        let trimmed = line.trim();
        let obj_type =
            matches!(trimmed, "blob" | "tree" | "commit" | "tag").then(|| trimmed.to_string());
        results.insert((*spec).clone(), obj_type);
    }
    Ok(())
}

/// Checks which `(commit_oid, rel_path)` pairs exist in Git using one batched `cat-file --batch-check` call.
pub(super) fn batch_commit_contains_paths(
    cli: &GitCli,
    repo_root: &Path,
    pairs: &[(String, String)],
    timeout: Duration,
) -> Result<HashSet<(String, String)>, RuntimeError> {
    let mut present = HashSet::new();
    if pairs.is_empty() {
        return Ok(present);
    }

    let mut seen = HashSet::with_capacity(pairs.len());
    let mut normal_pairs = Vec::new();
    let mut special_pairs = Vec::new();
    for (commit, path) in pairs {
        if !seen.insert((commit.as_str(), path.as_str())) {
            continue;
        }
        if commit.contains('\n')
            || commit.contains('\r')
            || path.contains('\n')
            || path.contains('\r')
        {
            special_pairs.push((commit.clone(), path.clone()));
        } else {
            normal_pairs.push((commit.clone(), path.clone()));
        }
    }

    if !normal_pairs.is_empty() {
        let specs: Vec<String> = normal_pairs
            .iter()
            .map(|(commit, path)| format!("{commit}:{path}"))
            .collect();
        let types = batch_check_object_types(cli, repo_root, &specs, timeout)?;
        for ((commit, path), spec) in normal_pairs.into_iter().zip(specs) {
            if types.get(&spec).and_then(Option::as_deref).is_some() {
                present.insert((commit, path));
            }
        }
    }

    for (commit, path) in special_pairs {
        if commit_contains_path(cli, repo_root, &commit, &path, timeout) {
            present.insert((commit, path));
        }
    }
    Ok(present)
}

/// Loads `TreeEntry` metadata for all requested `(commit, path)` pairs via chunked `git cat-file --batch`,
/// falling back to `read_tree_entries_for_paths` for newline paths or single trees exceeding the stdout cap.
pub(super) fn batch_read_tree_entries(
    cli: &GitCli,
    repo_root: &Path,
    paths_by_commit: HashMap<String, HashSet<String>>,
    timeout: Duration,
) -> Result<HashMap<String, HashMap<String, TreeEntry>>, RuntimeError> {
    let mut grouped: HashMap<(String, String), HashSet<String>> = HashMap::new();
    let mut fallback_by_commit: HashMap<String, Vec<String>> = HashMap::new();

    for (commit, paths) in paths_by_commit {
        for path in paths {
            if path.contains('\n') || path.contains('\r') {
                fallback_by_commit
                    .entry(commit.clone())
                    .or_default()
                    .push(path);
                continue;
            }
            let (parent_dir, file_name) = match path.rsplit_once('/') {
                Some((parent, name)) => (parent.to_string(), name.to_string()),
                None => (String::new(), path),
            };
            grouped
                .entry((commit.clone(), parent_dir))
                .or_default()
                .insert(file_name);
        }
    }

    let requests: Vec<TreeBatchRequest> = grouped
        .into_iter()
        .map(|((commit, parent_dir), wanted_names)| TreeBatchRequest {
            commit,
            parent_dir,
            wanted_names,
        })
        .collect();

    let mut result: HashMap<String, HashMap<String, TreeEntry>> = HashMap::new();
    for chunk in requests.chunks(MAX_TREE_BATCH_REQUESTS) {
        run_tree_batch_chunk(
            cli,
            repo_root,
            chunk,
            timeout,
            &mut result,
            &mut fallback_by_commit,
        )?;
    }

    for (commit, paths) in fallback_by_commit {
        let entries = read_tree_entries_for_paths(cli, repo_root, &commit, &paths, timeout)?;
        result.entry(commit).or_default().extend(entries);
    }
    Ok(result)
}

/// Executes one `git cat-file --batch` chunk, recursively halving on stdout truncation and falling
/// back to `read_tree_entries_for_paths` if a single tree object exceeds `DEFAULT_GIT_METADATA_MAX_BYTES`.
fn run_tree_batch_chunk(
    cli: &GitCli,
    repo_root: &Path,
    chunk: &[TreeBatchRequest],
    timeout: Duration,
    result: &mut HashMap<String, HashMap<String, TreeEntry>>,
    fallback_by_commit: &mut HashMap<String, Vec<String>>,
) -> Result<(), RuntimeError> {
    if chunk.is_empty() {
        return Ok(());
    }
    let mut stdin = String::new();
    for req in chunk {
        if req.parent_dir.is_empty() {
            stdin.push_str(&req.commit);
            stdin.push_str("^{tree}\n");
        } else {
            stdin.push_str(&req.commit);
            stdin.push(':');
            stdin.push_str(&req.parent_dir);
            stdin.push('\n');
        }
    }
    let out = run_git_timed(
        cli,
        &["cat-file", "--batch"],
        TimedGitSpec {
            cwd: repo_root,
            stdin: Some(stdin.as_bytes()),
            extra_env: &[],
            timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            cancel: None,
        },
    )?;
    if out.truncated {
        if chunk.len() > 1 {
            let mid = chunk.len() / 2;
            run_tree_batch_chunk(
                cli,
                repo_root,
                &chunk[..mid],
                timeout,
                result,
                fallback_by_commit,
            )?;
            return run_tree_batch_chunk(
                cli,
                repo_root,
                &chunk[mid..],
                timeout,
                result,
                fallback_by_commit,
            );
        }
        queue_request_for_fallback(&chunk[0], fallback_by_commit);
        return Ok(());
    }
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    parse_cat_file_batch_trees(&out.stdout, chunk, result)
}

/// Appends every requested repo-relative path from `req` into `fallback_by_commit`.
fn queue_request_for_fallback(
    req: &TreeBatchRequest,
    fallback_by_commit: &mut HashMap<String, Vec<String>>,
) {
    let target = fallback_by_commit.entry(req.commit.clone()).or_default();
    for name in &req.wanted_names {
        let full_path = if req.parent_dir.is_empty() {
            name.clone()
        } else {
            format!("{}/{name}", req.parent_dir)
        };
        target.push(full_path);
    }
}

/// Parses a `git cat-file --batch` stdout stream corresponding 1-to-1 with `requests` into `out`.
pub(super) fn parse_cat_file_batch_trees(
    stdout: &[u8],
    requests: &[TreeBatchRequest],
    out: &mut HashMap<String, HashMap<String, TreeEntry>>,
) -> Result<(), RuntimeError> {
    let mut pos = 0usize;
    for req in requests {
        let Some(rel_nl) = stdout[pos..].iter().position(|&b| b == b'\n') else {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                "truncated git cat-file --batch header".into(),
            )));
        };
        let header_end = pos + rel_nl;
        let header_bytes = stdout[pos..header_end]
            .strip_suffix(b"\r")
            .unwrap_or(&stdout[pos..header_end]);
        let header_str = std::str::from_utf8(header_bytes).map_err(|_| {
            RuntimeError::Git(GitError::CommandFailed(
                "non-utf8 git cat-file --batch header".into(),
            ))
        })?;
        pos = header_end + 1;

        match parse_batch_header(header_str)? {
            BatchHeader::Missing => {}
            BatchHeader::Object {
                oid_byte_len,
                obj_type,
                size,
            } => {
                let body_end = pos.checked_add(size).ok_or_else(|| {
                    RuntimeError::Git(GitError::CommandFailed(
                        "git cat-file --batch size overflow".into(),
                    ))
                })?;
                if body_end > stdout.len() {
                    return Err(RuntimeError::Git(GitError::CommandFailed(
                        "truncated git cat-file --batch body".into(),
                    )));
                }
                if obj_type == "tree" {
                    let commit_entries = out.entry(req.commit.clone()).or_default();
                    parse_raw_tree_entries(
                        &stdout[pos..body_end],
                        oid_byte_len,
                        &req.parent_dir,
                        &req.wanted_names,
                        commit_entries,
                    );
                }
                pos = body_end;
                if stdout.get(pos) == Some(&b'\n') {
                    pos += 1;
                }
            }
        }
    }
    Ok(())
}

/// Parses one `git cat-file --batch` header line as either `<oid> <type> <size>` or missing/ambiguous.
fn parse_batch_header(line: &str) -> Result<BatchHeader<'_>, RuntimeError> {
    let mut parts = line.split(' ');
    if let (Some(oid), Some(obj_type), Some(size_str), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
        && (oid.len() == 40 || oid.len() == 64)
        && oid.bytes().all(|b| b.is_ascii_hexdigit())
        && matches!(obj_type, "blob" | "tree" | "commit" | "tag")
        && let Ok(size) = size_str.parse::<usize>()
    {
        return Ok(BatchHeader::Object {
            oid_byte_len: oid.len() / 2,
            obj_type,
            size,
        });
    }
    if line.ends_with(" missing") || line.ends_with(" ambiguous") || line.ends_with(" excluded") {
        return Ok(BatchHeader::Missing);
    }
    Err(RuntimeError::Git(GitError::CommandFailed(format!(
        "unexpected git cat-file --batch header: {line}"
    ))))
}

/// Parses raw Git tree object records (`<mode> <name>\0<raw_oid>`) for `oid_byte_len` (20 or 32 bytes),
/// recording only requested `wanted_names` with 6-digit octal modes and skipping `040000` subtrees.
pub(super) fn parse_raw_tree_entries(
    raw: &[u8],
    oid_byte_len: usize,
    parent_dir: &str,
    wanted_names: &HashSet<String>,
    out: &mut HashMap<String, TreeEntry>,
) {
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let Some(rel_sp) = raw[cursor..].iter().position(|&b| b == b' ') else {
            break;
        };
        let mode_end = cursor + rel_sp;
        let Ok(raw_mode) = std::str::from_utf8(&raw[cursor..mode_end]) else {
            break;
        };
        let name_start = mode_end + 1;
        let Some(rel_nul) = raw[name_start..].iter().position(|&b| b == 0) else {
            break;
        };
        let name_end = name_start + rel_nul;
        let oid_start = name_end + 1;
        let Some(oid_end) = oid_start.checked_add(oid_byte_len) else {
            break;
        };
        if oid_end > raw.len() {
            break;
        }
        cursor = oid_end;

        if raw_mode == "40000" || raw_mode == "040000" {
            continue;
        }
        let name = String::from_utf8_lossy(&raw[name_start..name_end]);
        if !wanted_names.contains(name.as_ref()) {
            continue;
        }
        let mode = if raw_mode.len() < 6 {
            format!("{raw_mode:0>6}")
        } else {
            raw_mode.to_string()
        };
        let full_path = if parent_dir.is_empty() {
            name.into_owned()
        } else {
            format!("{parent_dir}/{name}")
        };
        out.insert(
            full_path,
            TreeEntry {
                mode,
                blob_oid: hex::encode(&raw[oid_start..oid_end]),
            },
        );
    }
}
