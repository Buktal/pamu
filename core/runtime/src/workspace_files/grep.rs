//! Bounded cross-file full-text search (Grep) powered by ripgrep's `ignore` + `grep-searcher` +
//! `grep-regex` libraries under Pamu's read-only workspace path boundary.

use std::{fs, io, ops::ControlFlow, path::Path};

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use pamu_provider_api::WorkspaceReferenceKind;

use crate::{RuntimeError, storage::SEARCH_MAX_QUERY_CHARS};

use super::{
    WORKSPACE_PREVIEW_MAX_BYTES, WorkspaceGrepMatch, WorkspaceGrepRequest, WorkspaceGrepResponse,
    search::walk_readonly_workspace, validate::canonicalize_workspace_root,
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
/// scanning hidden config files (`.mcp.json`, `.env`, etc.), following local non-network
/// symlinks/Windows NTFS junctions with cycle prevention, and skipping `.git`, binary, and > 8 MiB files.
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
            crate::error::WorkspaceFileError::InvalidQuery,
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
        .map_err(|_| RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidQuery))?;

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let mut matches = Vec::new();
    let mut truncated = false;
    let mut files_scanned = 0usize;

    walk_readonly_workspace(&canonical_root, |entry| {
        if entry.kind != WorkspaceReferenceKind::File {
            return ControlFlow::Continue(());
        }
        let Ok(file) = fs::File::open(&entry.target_path) else {
            return ControlFlow::Continue(());
        };
        let Ok(meta) = file.metadata() else {
            return ControlFlow::Continue(());
        };
        if !meta.is_file() || meta.len() > WORKSPACE_PREVIEW_MAX_BYTES {
            return ControlFlow::Continue(());
        }
        if files_scanned >= WORKSPACE_GREP_MAX_FILES_SCANNED {
            truncated = true;
            return ControlFlow::Break(());
        }
        files_scanned += 1;

        let mut sink = BoundedMatchSink {
            relative_path: &entry.relative_path,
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
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    });

    Ok(WorkspaceGrepResponse {
        query: query.to_string(),
        matches,
        truncated,
        files_scanned,
    })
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
    let end = line.floor_char_boundary(max_bytes);
    line[..end].to_string()
}
