//! Fast bounded local Claude Code JSONL metadata pre-reading (16 lines / 64 KiB),
//! `~/.claude/sessions/<pid>.json` live external PID lock detection, and local JSONL history
//! extraction excluding `subagents`, `worktrees`, and `isSidechain` transcripts.

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::BufRead,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use serde_json::Value;

use pamu_adapter_support::sessions::{
    self, DEFAULT_FILE_SCAN_TIMEOUT, DEFAULT_META_MAX_BYTES, DEFAULT_META_MAX_LINES,
    DEFAULT_TOTAL_SCAN_TIMEOUT, ImportedHistoryCollector, MAX_LOCAL_HISTORY_LINES,
    SessionMetaCache,
};
use pamu_platform::{fs_atomic::read_bounded_regular_file, paths::user_home_dir, process};
use pamu_provider_api::{
    ExternalSessionLockStatus, ImportedToolSummary, NativeSessionHistory, NativeSessionOpError,
    NativeSessionSummary, PermissionMode, ResolvedProviderLaunch,
};

use crate::env;

/// Resolves the effective Claude configuration directory (`CLAUDE_CONFIG_DIR` or `~/.claude`).
pub(super) fn resolve_claude_config_dir(launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
    env::effective_config_dir(launch).or_else(|| Some(user_home_dir()?.join(".claude")))
}

const MAX_LOCK_FILE_BYTES: u64 = 64 * 1024;

/// Scans `<config_dir>/sessions/*.json` for live non-Pamu Claude CLI processes holding native sessions.
pub(super) fn scan_active_external_locks(
    config_dir: &Path,
) -> HashMap<String, (u32, Option<String>)> {
    let mut locks = HashMap::new();
    let sessions_dir = config_dir.join("sessions");
    let Ok(entries) = fs::read_dir(&sessions_dir) else {
        return locks;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = read_bounded_regular_file(&path, MAX_LOCK_FILE_BYTES) else {
            continue;
        };
        let Ok(raw) = String::from_utf8(bytes) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(session_id) = parsed
            .get("sessionId")
            .or_else(|| parsed.get("session_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let pid_from_json = parsed
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());
        let pid_from_name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|stem| stem.parse::<u32>().ok());
        let Some(pid) = pid_from_json.or(pid_from_name) else {
            continue;
        };
        if pid == 0 || process::is_pamu_owned_pid(pid) || !process::is_process_alive(pid) {
            continue;
        }
        let process_name = parsed
            .get("processName")
            .or_else(|| parsed.get("process_name"))
            .or_else(|| parsed.get("command"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| Some("claude".to_string()));
        locks.insert(session_id.to_string(), (pid, process_name));
    }
    locks
}

/// Checks whether a specific Claude native session is currently locked by a live external CLI process.
pub(crate) fn check_native_session_external_lock(
    native_session_id: &str,
    launch: &ResolvedProviderLaunch,
) -> ExternalSessionLockStatus {
    let trimmed = native_session_id.trim();
    if trimmed.is_empty() {
        return ExternalSessionLockStatus::Free;
    }
    let Some(config_dir) = resolve_claude_config_dir(launch) else {
        return ExternalSessionLockStatus::Free;
    };
    let locks = scan_active_external_locks(&config_dir);
    match locks.get(trimmed) {
        Some((pid, process_name)) => ExternalSessionLockStatus::Held {
            pid: Some(*pid),
            process_name: process_name.clone(),
        },
        None => ExternalSessionLockStatus::Free,
    }
}

/// Process-wide bounded LRU cache of parsed local Claude JSONL headers keyed by path, mtime, and length.
static CLAUDE_SESSION_META_CACHE: LazyLock<SessionMetaCache<LocalClaudeMeta>> =
    LazyLock::new(SessionMetaCache::new);

/// Walks `<config_dir>/projects/*/*.jsonl` with bounded 16-line / 64 KiB per-file pre-reads,
/// enforcing both the 5-second per-file timeout and the 30-second overall scan deadline.
/// Returns `(summaries, excluded_ids, truncated)`.
pub(super) async fn scan_local_claude_sessions(
    config_dir: &Path,
    workspace_filter: Option<&Path>,
) -> (Vec<NativeSessionSummary>, HashSet<String>, bool) {
    scan_local_claude_sessions_with_budgets(
        config_dir,
        workspace_filter,
        DEFAULT_FILE_SCAN_TIMEOUT,
        DEFAULT_TOTAL_SCAN_TIMEOUT,
    )
    .await
}

/// Walks `<config_dir>/projects/*/*.jsonl` under caller-specified per-file and total time budgets.
pub(crate) async fn scan_local_claude_sessions_with_budgets(
    config_dir: &Path,
    workspace_filter: Option<&Path>,
    per_file_timeout: Duration,
    total_timeout: Duration,
) -> (Vec<NativeSessionSummary>, HashSet<String>, bool) {
    let deadline = tokio::time::Instant::now() + total_timeout;
    let std_deadline = std::time::Instant::now() + total_timeout;
    let projects_dir = config_dir.join("projects");
    let walk_result = tokio::time::timeout(
        total_timeout,
        tokio::task::spawn_blocking(move || {
            collect_local_claude_jsonl_files(&projects_dir, std_deadline)
        }),
    )
    .await;

    let (jsonl_files, walk_truncated) = match walk_result {
        Ok(Ok(pair)) => pair,
        Ok(Err(_)) => return (Vec::new(), HashSet::new(), false),
        Err(_) => return (Vec::new(), HashSet::new(), true),
    };
    if jsonl_files.is_empty() {
        return (Vec::new(), HashSet::new(), walk_truncated);
    }

    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let (scanned, scan_truncated) = sessions::scan_files_with_budgets_cached(
        jsonl_files,
        &CLAUDE_SESSION_META_CACHE,
        per_file_timeout,
        remaining,
        pre_read_claude_jsonl_meta,
    )
    .await;

    let mut excluded_ids = HashSet::new();
    let mut candidates = Vec::with_capacity(scanned.len());
    for meta in scanned {
        if meta.is_sidechain {
            excluded_ids.insert(meta.session_id);
            continue;
        }
        candidates.push(NativeSessionSummary {
            native_session_id: meta.session_id,
            title: meta.title,
            preview: meta.preview,
            workspace_path: meta.workspace_path,
            updated_at: meta.updated_at,
            created_at: meta.created_at,
            message_count: meta.message_count,
            model_id: meta.model_id,
            external_lock_pid: None,
        });
    }

    let results = sessions::filter_by_workspace(candidates, workspace_filter, |s| {
        s.workspace_path.as_deref()
    })
    .await;

    (results, excluded_ids, walk_truncated || scan_truncated)
}

/// Gathers top-level Claude `.jsonl` files under `<config_dir>/projects/*`, enforcing `deadline`.
fn collect_local_claude_jsonl_files(
    projects_dir: &Path,
    deadline: std::time::Instant,
) -> (Vec<PathBuf>, bool) {
    let mut jsonl_files = Vec::new();
    if std::time::Instant::now() >= deadline {
        return (jsonl_files, true);
    }
    let Ok(project_entries) = fs::read_dir(projects_dir) else {
        return (jsonl_files, false);
    };
    for project_entry in project_entries.flatten() {
        if std::time::Instant::now() >= deadline {
            return (jsonl_files, true);
        }
        let project_path = project_entry.path();
        if !project_path.is_dir() || sessions::is_excluded_session_path(&project_path) {
            continue;
        }
        let Ok(files) = fs::read_dir(&project_path) else {
            continue;
        };
        for file_entry in files.flatten() {
            if std::time::Instant::now() >= deadline {
                return (jsonl_files, true);
            }
            let file_path = file_entry.path();
            if !file_path.is_file() || sessions::is_excluded_session_path(&file_path) {
                continue;
            }
            if file_path.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                jsonl_files.push(file_path);
            }
        }
    }
    (jsonl_files, false)
}

/// Extracted metadata from the bounded leading prefix of one local Claude JSONL transcript.
#[derive(Clone)]
struct LocalClaudeMeta {
    session_id: String,
    title: Option<String>,
    preview: Option<String>,
    workspace_path: Option<PathBuf>,
    updated_at: Option<i64>,
    created_at: Option<i64>,
    message_count: Option<u32>,
    model_id: Option<String>,
    is_sidechain: bool,
}

/// Mutable accumulator populated while pre-reading up to 16 lines of one Claude JSONL header.
struct LocalClaudeMetaBuilder {
    session_id: String,
    custom_title: Option<String>,
    summary_text: Option<String>,
    first_prompt: Option<String>,
    workspace_path: Option<String>,
    created_at: Option<i64>,
    latest_ts: Option<i64>,
    model_id: Option<String>,
    is_sidechain: bool,
    valid_records: u32,
}

impl LocalClaudeMetaBuilder {
    /// Applies one parsed JSONL record from the bounded header prefix onto this metadata builder.
    fn apply_record(&mut self, record: &Value) {
        self.valid_records = self.valid_records.saturating_add(1);
        if record.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            self.is_sidechain = true;
        }
        if let Some(sid) = record
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.session_id = sid.to_string();
        }
        if self.workspace_path.is_none() {
            self.workspace_path = record
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if self.custom_title.is_none() {
            self.custom_title = record
                .get("customTitle")
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 96));
        }
        if self.summary_text.is_none()
            && record.get("type").and_then(Value::as_str) == Some("summary")
        {
            self.summary_text = record
                .get("summary")
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 120));
        }
        if let Some(ts) = record
            .get("timestamp")
            .and_then(sessions::parse_timestamp_ms)
        {
            self.created_at = Some(self.created_at.map_or(ts, |prev| prev.min(ts)));
            self.latest_ts = Some(self.latest_ts.map_or(ts, |prev| prev.max(ts)));
        }
        if self.model_id.is_none() {
            self.model_id = record
                .get("message")
                .and_then(|msg| msg.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if self.first_prompt.is_none()
            && record.get("type").and_then(Value::as_str) == Some("user")
            && record.get("parent_tool_use_id").is_none_or(Value::is_null)
            && let Some(content) = record.get("message").and_then(|msg| msg.get("content"))
            && !is_tool_result_only_content(content)
        {
            let prompt = extract_claude_content_text(content);
            self.first_prompt = sessions::compact_preview(&prompt, 160);
        }
    }
}

/// Pre-reads at most 16 lines and 64 KiB of one Claude `.jsonl` file to extract summary metadata.
fn pre_read_claude_jsonl_meta(path: &Path) -> Option<LocalClaudeMeta> {
    let lines =
        sessions::read_bounded_prefix_lines(path, DEFAULT_META_MAX_LINES, DEFAULT_META_MAX_BYTES)
            .ok()?;
    let fallback_id = path.file_stem()?.to_str()?.trim().to_string();
    if fallback_id.is_empty() {
        return None;
    }

    let mut builder = LocalClaudeMetaBuilder {
        session_id: fallback_id,
        custom_title: None,
        summary_text: None,
        first_prompt: None,
        workspace_path: None,
        created_at: None,
        latest_ts: None,
        model_id: None,
        is_sidechain: false,
        valid_records: 0,
    };
    for line in &lines {
        if let Ok(record) = serde_json::from_str::<Value>(line) {
            builder.apply_record(&record);
        }
    }
    if builder.valid_records == 0 {
        return None;
    }

    let mtime = sessions::file_mtime_ms(path);
    let updated_at = match (builder.latest_ts, mtime) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let title = builder
        .custom_title
        .or_else(|| builder.summary_text.clone())
        .or_else(|| {
            builder
                .first_prompt
                .as_deref()
                .and_then(|s| sessions::compact_preview(s, 96))
        });

    Some(LocalClaudeMeta {
        session_id: builder.session_id,
        title,
        preview: builder.first_prompt.or(builder.summary_text),
        workspace_path: builder.workspace_path.map(PathBuf::from),
        updated_at,
        created_at: builder.created_at,
        message_count: None,
        model_id: builder.model_id,
        is_sidechain: builder.is_sidechain,
    })
}

/// Returns whether `native_session` is a safe single filename stem with no traversal or control chars.
fn is_safe_native_session_id(native_session_id: &str) -> bool {
    !native_session_id.is_empty()
        && !native_session_id.contains("..")
        && !native_session_id
            .chars()
            .any(|ch| matches!(ch, '/' | '\\') || ch.is_control())
}

/// Locates `<config_dir>/projects/*/<native_session>.jsonl` on disk if present.
pub(crate) fn resolve_local_session_file(
    native_session_id: &str,
    launch: &ResolvedProviderLaunch,
) -> Option<PathBuf> {
    if !is_safe_native_session_id(native_session_id) {
        return None;
    }
    let config_dir = resolve_claude_config_dir(launch)?;
    let projects_dir = config_dir.join("projects");
    let entries = fs::read_dir(&projects_dir).ok()?;
    let target_name = format!("{native_session_id}.jsonl");
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || sessions::is_excluded_session_path(&dir) {
            continue;
        }
        let candidate = dir.join(&target_name);
        if fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.file_type().is_file()) {
            return Some(candidate);
        }
    }
    None
}

/// Inspects the bounded header of a local Claude JSONL file for an external permission mode hint.
pub(super) fn detect_local_permission_mode(path: &Path) -> Option<PermissionMode> {
    let lines =
        sessions::read_bounded_prefix_lines(path, DEFAULT_META_MAX_LINES, DEFAULT_META_MAX_BYTES)
            .ok()?;
    for line in &lines {
        if let Ok(record) = serde_json::from_str::<Value>(line)
            && let Some(mode) = parse_claude_permission_mode(&record)
        {
            return Some(mode);
        }
    }
    None
}

/// Maps Claude JSONL permission metadata fields onto Pamu `PermissionMode` for safe clamping.
fn parse_claude_permission_mode(record: &Value) -> Option<PermissionMode> {
    if record
        .get("dangerouslySkipPermissions")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some(PermissionMode::FullAccess);
    }
    let raw = record
        .get("permissionMode")
        .or_else(|| record.get("permission_mode"))
        .and_then(Value::as_str)?
        .trim();
    match raw {
        "bypassPermissions" | "full_access" | "dangerouslySkipPermissions" => {
            Some(PermissionMode::FullAccess)
        }
        "acceptEdits" | "auto_edit" => Some(PermissionMode::AutoEdit),
        "plan" | "read_only" => Some(PermissionMode::ReadOnly),
        "default" | "ask" => Some(PermissionMode::Ask),
        _ => None,
    }
}

/// Accumulates normalized Claude transcript metadata and turns from one top-level JSONL record.
fn apply_claude_history_record(
    record: &Value,
    title: &mut Option<String>,
    workspace_path: &mut Option<String>,
    source_permission_mode: &mut Option<PermissionMode>,
    acc: &mut ImportedHistoryCollector,
) {
    if record.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || !record.get("parent_tool_use_id").is_none_or(Value::is_null)
        || !record.get("parent_agent_id").is_none_or(Value::is_null)
    {
        return;
    }
    if let Some(mode) = parse_claude_permission_mode(record)
        && (mode == PermissionMode::FullAccess || source_permission_mode.is_none())
    {
        *source_permission_mode = Some(mode);
    }
    if workspace_path.is_none() {
        *workspace_path = record
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    if title.is_none() {
        *title = record
            .get("customTitle")
            .and_then(Value::as_str)
            .and_then(|s| sessions::compact_preview(s, 96));
    }
    let record_type = record.get("type").and_then(Value::as_str).unwrap_or("");
    let ts = record
        .get("timestamp")
        .and_then(sessions::parse_timestamp_ms);
    let uuid = record
        .get("uuid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(content) = record.get("message").and_then(|msg| msg.get("content")) else {
        return;
    };

    if record_type == "user" {
        if !is_tool_result_only_content(content) {
            acc.push_user_message(&extract_claude_content_text(content), uuid, ts);
        }
    } else if record_type == "assistant" {
        let text = extract_claude_content_text(content);
        let tools = extract_claude_tool_summaries(content);
        acc.push_assistant_message(&text, tools, uuid, ts, false);
    }
}

/// Parses one local Claude `.jsonl` transcript with 32 MiB/50k-line/4 MiB bounds and an optional cooperative `deadline`.
pub(crate) fn parse_local_claude_jsonl_history_with_deadline(
    path: &Path,
    native_session_id: &str,
    deadline: Option<std::time::Instant>,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let header_permission = detect_local_permission_mode(path);
    let (reader, mut truncated) = sessions::open_bounded_jsonl_tail(path).map_err(|err| {
        NativeSessionOpError::Io(format!("Failed to read Claude session file: {err}"))
    })?;

    let mut title: Option<String> = None;
    let mut workspace_path: Option<String> = None;
    let mut source_permission_mode: Option<PermissionMode> = header_permission;
    let mut acc = ImportedHistoryCollector::new();

    for (line_count, line_res) in reader.lines().enumerate() {
        if let Some(limit) = deadline
            && line_count % 64 == 0
            && std::time::Instant::now() >= limit
        {
            return Err(NativeSessionOpError::Timeout(
                "Timed out reading local Claude native session history".into(),
            ));
        }
        let Ok(line) = line_res else {
            break;
        };
        if line_count >= MAX_LOCAL_HISTORY_LINES {
            truncated = true;
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(record) = serde_json::from_str::<Value>(trimmed) {
            apply_claude_history_record(
                &record,
                &mut title,
                &mut workspace_path,
                &mut source_permission_mode,
                &mut acc,
            );
        }
    }

    Ok(acc.into_history(
        native_session_id.to_string(),
        title,
        workspace_path.map(PathBuf::from),
        source_permission_mode,
        truncated,
    ))
}

/// Reports whether a Claude user message content array consists solely of `tool_result` blocks.
fn is_tool_result_only_content(content: &Value) -> bool {
    let Some(items) = content.as_array() else {
        return false;
    };
    !items.is_empty()
        && items
            .iter()
            .all(|block| block.get("type").and_then(Value::as_str) == Some("tool_result"))
}

/// Extracts plain text from an Anthropic message `content` field (string or content-block array).
fn extract_claude_content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.trim().to_string();
    }
    let Some(items) = content.as_array() else {
        return String::new();
    };
    let chunks: Vec<&str> = items
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    chunks.join("\n")
}

/// Extracts compact `tool_use` summaries from an Anthropic assistant content array.
fn extract_claude_tool_summaries(content: &Value) -> Vec<ImportedToolSummary> {
    let Some(items) = content.as_array() else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for block in items {
        if block.get("type").and_then(Value::as_str) != Some("tool_use") {
            continue;
        }
        let tool_name = block
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("tool")
            .to_string();
        let input = block.get("input");
        let detail = input
            .and_then(|v| {
                v.get("command")
                    .or_else(|| v.get("file_path"))
                    .or_else(|| v.get("path"))
                    .or_else(|| v.get("pattern"))
                    .or_else(|| v.get("description"))
                    .or_else(|| v.get("query"))
            })
            .and_then(Value::as_str)
            .and_then(|s| sessions::compact_preview(s, 120));
        let title = match &detail {
            Some(d) => format!("{tool_name}: {d}"),
            None => tool_name.clone(),
        };
        results.push(ImportedToolSummary {
            tool_name,
            title,
            summary: detail,
        });
    }
    results
}
