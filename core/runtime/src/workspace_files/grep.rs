//! Bounded cross-file full-text search (Grep) powered by ripgrep's `ignore` + `grep-searcher` +
//! `grep-regex` libraries under Pamu's unified workspace path boundary.

use std::{fs, io, path::Path};

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use pamu_provider_api::util::is_within_canonical_root;

use crate::{RuntimeError, storage::SEARCH_MAX_QUERY_CHARS};

use super::{
    WORKSPACE_PREVIEW_MAX_BYTES, WorkspaceGrepMatch, WorkspaceGrepRequest, WorkspaceGrepResponse,
    search::{build_workspace_walker, to_posix_relative_path},
    validate::{canonicalize_workspace_root, contains_git_metadata_relative},
};

/// Default match limit returned by one cross-file grep request.
pub const WORKSPACE_GREP_DEFAULT_MAX_RESULTS: usize = 200;

/// Hard upper bound on matches returned by one cross-file grep request.
pub const WORKSPACE_GREP_MAX_RESULTS: usize = 500;

/// Hard upper bound on files inspected by one cross-file grep request.
pub const WORKSPACE_GREP_MAX_FILES_SCANNED: usize = 25_000;

/// Hard UTF-8 byte ceiling per returned matching line preview.
pub const WORKSPACE_GREP_MAX_LINE_BYTES: usize = 512;

/// Runs a bounded cross-file full-text search within `workspace_root`, honoring `.gitignore`,
/// scanning hidden config files (`.mcp.json`, `.env`, etc.), skipping binary and > 8 MiB files,
/// and enforcing `realpath` boundary safety.
pub(crate) fn grep_workspace_files(
    workspace_root: &Path,
    request: &WorkspaceGrepRequest,
) -> Result<WorkspaceGrepResponse, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let query = request.query.trim();
    if query.is_empty() {
        return Ok(WorkspaceGrepResponse {
            query: String::new(),
            matches: Vec::new(),
            truncated: false,
            files_scanned: 0,
        });
    }
    if query.chars().count() > SEARCH_MAX_QUERY_CHARS {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    }

    let max_results = request
        .max_results
        .unwrap_or(WORKSPACE_GREP_DEFAULT_MAX_RESULTS)
        .clamp(1, WORKSPACE_GREP_MAX_RESULTS);

    let matcher = RegexMatcherBuilder::new()
        .fixed_strings(!request.regex)
        .case_insensitive(!request.case_sensitive)
        .build(query)
        .map_err(|_| RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath))?;

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let mut matches = Vec::new();
    let mut truncated = false;
    let mut files_scanned = 0usize;

    for result in build_workspace_walker(&canonical_root) {
        let Ok(entry) = result else {
            continue;
        };
        let Some((target_path, relative_path)) = resolve_grep_entry(&canonical_root, &entry) else {
            continue;
        };
        let Ok(file) = fs::File::open(&target_path) else {
            continue;
        };
        let Ok(meta) = file.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > WORKSPACE_PREVIEW_MAX_BYTES {
            continue;
        }
        if files_scanned >= WORKSPACE_GREP_MAX_FILES_SCANNED {
            truncated = true;
            break;
        }
        files_scanned += 1;

        let mut sink = BoundedMatchSink {
            relative_path: &relative_path,
            matches: &mut matches,
            max_results,
            truncated: &mut truncated,
        };
        let _ = searcher.search_reader(
            &matcher,
            std::io::Read::take(file, WORKSPACE_PREVIEW_MAX_BYTES),
            &mut sink,
        );
        if truncated {
            break;
        }
    }

    Ok(WorkspaceGrepResponse {
        query: query.to_string(),
        matches,
        truncated,
        files_scanned,
    })
}

/// Validates one walked entry against `canonical_root` and returns `(target_path, relative_path)`.
fn resolve_grep_entry(
    canonical_root: &Path,
    entry: &ignore::DirEntry,
) -> Option<(std::path::PathBuf, String)> {
    if entry.depth() == 0 {
        return None;
    }
    let file_type = entry.file_type()?;
    let target_path = if file_type.is_symlink() {
        let resolved = dunce::canonicalize(entry.path()).ok()?;
        if !resolved.is_file()
            || !is_within_canonical_root(canonical_root, &resolved)
            || contains_git_metadata_relative(canonical_root, &resolved)
        {
            return None;
        }
        resolved
    } else if file_type.is_file() {
        entry.path().to_path_buf()
    } else {
        return None;
    };
    let rel_path = entry.path().strip_prefix(canonical_root).ok()?;
    let relative_path = to_posix_relative_path(rel_path)?;
    Some((target_path, relative_path))
}

/// `grep-searcher` sink collecting bounded UTF-8 line previews until `max_results` is reached.
struct BoundedMatchSink<'a> {
    relative_path: &'a str,
    matches: &'a mut Vec<WorkspaceGrepMatch>,
    max_results: usize,
    truncated: &'a mut bool,
}

impl Sink for BoundedMatchSink<'_> {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        if self.matches.len() >= self.max_results {
            *self.truncated = true;
            return Ok(false);
        }
        let line_number = mat.line_number().unwrap_or(1);
        let raw_line = String::from_utf8_lossy(mat.bytes());
        let trimmed = raw_line.trim_end_matches(['\r', '\n']);
        let line_text = truncate_utf8_line(trimmed, WORKSPACE_GREP_MAX_LINE_BYTES);
        self.matches.push(WorkspaceGrepMatch {
            relative_path: self.relative_path.to_string(),
            line_number,
            line_text,
        });
        Ok(true)
    }
}

/// Truncates `line` to at most `max_bytes` along a valid UTF-8 character boundary.
fn truncate_utf8_line(line: &str, max_bytes: usize) -> String {
    if line.len() <= max_bytes {
        return line.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    line[..end].to_string()
}
