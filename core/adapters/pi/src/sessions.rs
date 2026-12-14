//! Local Pi `.jsonl` tree-session discovery (16-line / 64 KiB bounded metadata pre-read) and
//! main-branch history extraction. Reconstructs the active linear conversation path by walking
//! `id` -> `parentId` links from the active leaf back to root, returning canonical `.jsonl` file
//! paths as `native_session` handles for direct native `--session` resume.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::Value;
use tokio::time::timeout;

use pamu_adapter_support::sessions::{
    self, DEFAULT_META_MAX_BYTES, DEFAULT_META_MAX_LINES, DEFAULT_SCAN_MAX_TOTAL,
    DEFAULT_SCAN_PAGE_SIZE,
};
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, ProviderSettings,
};

/// Per-file timeout ceiling when pre-reading Pi `.jsonl` metadata headers.
const PI_FILE_PRE_READ_TIMEOUT: Duration = Duration::from_secs(5);

/// Total wall-clock scan timeout across all Pi `.jsonl` session files (returns partial results).
const PI_SCAN_TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum subdirectory nesting depth scanned beneath the Pi sessions root.
const PI_SESSION_WALK_MAX_DEPTH: usize = 4;

/// Maximum byte budget read from a single Pi `.jsonl` transcript file when reconstructing history.
const MAX_PI_HISTORY_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum line count read from a single Pi `.jsonl` transcript file when reconstructing history.
pub(crate) const MAX_PI_HISTORY_LINES: usize = 20_000;

/// Maximum per-turn text byte budget retained during Pi history import before marking truncated.
pub(crate) const MAX_PI_FIELD_BYTES: usize = 64 * 1024;

/// Wall-clock deadline for reconstructing history from a single Pi `.jsonl` transcript file.
const PI_HISTORY_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// Resolves the root directory where Pi stores `.jsonl` session files for this instance.
pub(crate) fn resolve_pi_sessions_dir(settings: &ProviderSettings) -> Option<PathBuf> {
    if let Some((_, raw)) = settings
        .runtime
        .environment
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PI_SESSION_DIR"))
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some((_, raw)) = settings
        .runtime
        .environment
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PI_CODING_AGENT_DIR"))
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("sessions"));
        }
    }
    if let Some(raw) = std::env::var_os("PI_SESSION_DIR")
        && !raw.is_empty()
    {
        return Some(PathBuf::from(raw));
    }
    if let Some(raw) = std::env::var_os("PI_CODING_AGENT_DIR")
        && !raw.is_empty()
    {
        return Some(PathBuf::from(raw).join("sessions"));
    }
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    } else {
        std::env::var_os("HOME")
    }?;
    Some(
        PathBuf::from(home)
            .join(".pi")
            .join("agent")
            .join("sessions"),
    )
}

/// Scans local Pi `.jsonl` session files using bounded 16-line / 64 KiB per-file pre-reads.
pub(crate) async fn run_list_native_sessions(
    request: NativeSessionListRequest,
    settings: ProviderSettings,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let Some(root) = resolve_pi_sessions_dir(&settings) else {
        return Ok(NativeSessionListPage::default());
    };
    if !root.is_dir() {
        return Ok(NativeSessionListPage::default());
    }

    let mut files = Vec::new();
    collect_jsonl_files(&root, 0, &mut files);

    let deadline = Instant::now() + PI_SCAN_TOTAL_TIMEOUT;
    let mut scan_truncated = false;
    let mut summaries = Vec::new();
    for file_path in files {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            scan_truncated = true;
            break;
        };
        let step_budget = PI_FILE_PRE_READ_TIMEOUT.min(remaining);
        let path_for_task = file_path.clone();
        let read_result = timeout(
            step_budget,
            tokio::task::spawn_blocking(move || pre_read_pi_session_meta(&path_for_task)),
        )
        .await;
        match read_result {
            Err(_) => {
                scan_truncated = true;
                if Instant::now() >= deadline {
                    break;
                }
                continue;
            }
            Ok(Ok(Some(summary))) => {
                if !sessions::workspace_matches(
                    summary.workspace_path.as_deref(),
                    request.workspace.as_deref(),
                ) {
                    continue;
                }
                summaries.push(summary);
            }
            _ => continue,
        }
    }

    let limit = if request.limit == 0 {
        DEFAULT_SCAN_PAGE_SIZE
    } else {
        request.limit
    };
    let mut page = sessions::paginate_summaries(
        summaries,
        limit,
        request.cursor.as_deref(),
        DEFAULT_SCAN_MAX_TOTAL,
    );
    if scan_truncated {
        page.truncated = true;
    }
    Ok(page)
}

/// Parses the active main branch of one Pi tree-structured `.jsonl` session file into read-only turns.
pub(crate) async fn run_read_native_session_history(
    native_session: String,
    _workspace: Option<PathBuf>,
    _settings: ProviderSettings,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let trimmed = native_session.trim().to_string();
    if trimmed.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "缺少有效的 Pi 原生会话文件路径".into(),
        ));
    }
    let path = PathBuf::from(&trimmed);
    if !path.is_file() {
        return Err(NativeSessionOpError::NotFound(format!(
            "Pi 原生会话文件不存在：{trimmed}"
        )));
    }
    let deadline = Instant::now() + PI_HISTORY_READ_TIMEOUT;
    timeout(
        PI_HISTORY_READ_TIMEOUT,
        tokio::task::spawn_blocking(move || parse_pi_tree_jsonl_history(&path, &trimmed, deadline)),
    )
    .await
    .map_err(|_| NativeSessionOpError::Timeout("读取 Pi 原生会话历史超时".into()))?
    .map_err(|err| NativeSessionOpError::Io(format!("读取 Pi 会话历史任务失败：{err}")))?
}

/// Recursively gathers `.jsonl` files under `dir` up to `PI_SESSION_WALK_MAX_DEPTH`, skipping auxiliary directories.
fn collect_jsonl_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > PI_SESSION_WALK_MAX_DEPTH || sessions::is_excluded_session_path(dir) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if sessions::is_excluded_session_path(&path) {
            continue;
        }
        if path.is_dir() {
            collect_jsonl_files(&path, depth + 1, out);
        } else if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

/// Pre-reads at most 16 lines and 64 KiB from one Pi `.jsonl` session file to build its summary.
fn pre_read_pi_session_meta(path: &Path) -> Option<NativeSessionSummary> {
    let lines =
        sessions::read_bounded_prefix_lines(path, DEFAULT_META_MAX_LINES, DEFAULT_META_MAX_BYTES)
            .ok()?;
    let canonical = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let native_session = canonical.to_str()?.to_string();

    let mut title: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut workspace_path: Option<String> = None;
    let mut created_at: Option<i64> = None;
    let mut latest_ts: Option<i64> = None;
    let mut model_id: Option<String> = None;
    let mut valid_records = 0u32;

    for line in &lines {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        valid_records = valid_records.saturating_add(1);
        let record_type = record.get("type").and_then(Value::as_str).unwrap_or("");

        if record_type == "session" {
            if workspace_path.is_none() {
                workspace_path = record
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            if title.is_none() {
                title = record
                    .get("title")
                    .or_else(|| record.get("name"))
                    .and_then(Value::as_str)
                    .and_then(|s| sessions::compact_preview(s, 96));
            }
        }
        if record_type == "session_info" && title.is_none() {
            title = record
                .get("name")
                .or_else(|| record.get("title"))
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 96));
        }
        if model_id.is_none() && record_type == "model_change" {
            model_id = record
                .get("modelId")
                .or_else(|| record.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        if let Some(ts) = record
            .get("timestamp")
            .and_then(sessions::parse_timestamp_ms)
        {
            created_at = Some(created_at.map_or(ts, |prev| prev.min(ts)));
            latest_ts = Some(latest_ts.map_or(ts, |prev| prev.max(ts)));
        }
        if first_prompt.is_none()
            && let Some((role, text, _)) = extract_pi_message_record(&record)
            && role.eq_ignore_ascii_case("user")
            && !text.is_empty()
        {
            first_prompt = sessions::compact_preview(&text, 160);
        }
    }

    if valid_records == 0 {
        return None;
    }

    let mtime = sessions::file_mtime_ms(path);
    let updated_at = match (latest_ts, mtime) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let resolved_title = title.or_else(|| {
        first_prompt
            .as_deref()
            .and_then(|s| sessions::compact_preview(s, 96))
    });

    Some(NativeSessionSummary {
        native_session,
        title: resolved_title,
        preview: first_prompt,
        workspace_path: workspace_path.map(PathBuf::from),
        updated_at,
        created_at,
        message_count: None,
        model_id,
        external_lock_pid: None,
    })
}

/// Compact extracted message node stored per line after dropping raw JSON payloads.
pub(crate) struct ParsedPiNode {
    entry_id: Option<String>,
    parent_id: Option<String>,
    timestamp_ms: Option<i64>,
    message: Option<(String, String, Vec<ImportedToolSummary>)>,
}

/// Parsed bounded Pi tree file metadata and lightweight message nodes before branch reconstruction.
pub(crate) struct ParsedPiTreeFile {
    title: Option<String>,
    workspace_path: Option<String>,
    pub(crate) records: Vec<ParsedPiNode>,
    by_id: HashMap<String, usize>,
    explicit_leaf: Option<String>,
    last_id: Option<String>,
    pub(crate) truncated: bool,
}

// Truncates text on a valid UTF-8 character boundary within max_bytes, reporting whether truncation occurred.
fn truncate_to_utf8_byte_budget(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// Streams a Pi `.jsonl` file into lightweight nodes within explicit byte, line, field, and time budgets.
pub(crate) fn read_pi_tree_records(
    path: &Path,
    deadline: Instant,
) -> Result<ParsedPiTreeFile, NativeSessionOpError> {
    let file = File::open(path)
        .map_err(|err| NativeSessionOpError::Io(format!("读取 Pi 会话文件失败：{err}")))?;
    let exceeds_file_bytes = file
        .metadata()
        .map(|meta| meta.len() > MAX_PI_HISTORY_FILE_BYTES)
        .unwrap_or(false);
    let mut parsed = ParsedPiTreeFile {
        title: None,
        workspace_path: None,
        records: Vec::new(),
        by_id: HashMap::new(),
        explicit_leaf: None,
        last_id: None,
        truncated: exceeds_file_bytes,
    };

    for (line_idx, line_res) in BufReader::new(file.take(MAX_PI_HISTORY_FILE_BYTES))
        .lines()
        .take(MAX_PI_HISTORY_LINES + 1)
        .enumerate()
    {
        if Instant::now() >= deadline {
            return Err(NativeSessionOpError::Timeout(
                "读取 Pi 原生会话历史超时".into(),
            ));
        }
        if line_idx == MAX_PI_HISTORY_LINES {
            parsed.truncated = true;
            break;
        }
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let record_type = record.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(leaf) = record
            .get("leafId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            parsed.explicit_leaf = Some(leaf.to_string());
        }
        if record_type == "session" {
            parsed.workspace_path = parsed.workspace_path.or_else(|| {
                record
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
            parsed.title = parsed.title.or_else(|| {
                record
                    .get("title")
                    .or_else(|| record.get("name"))
                    .and_then(Value::as_str)
                    .and_then(|s| sessions::compact_preview(s, 96))
            });
            continue;
        }
        if record_type == "session_info" {
            if let Some(name) = record
                .get("name")
                .or_else(|| record.get("title"))
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 96))
            {
                parsed.title = Some(name);
            }
            continue;
        }
        let entry_id = record
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let parent_id = record
            .get("parentId")
            .or_else(|| record.get("parent_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let timestamp_ms = record
            .get("timestamp")
            .and_then(sessions::parse_timestamp_ms);
        let message = extract_pi_message_record(&record).map(|(role, raw_text, tools)| {
            let (bounded_text, text_truncated) =
                truncate_to_utf8_byte_budget(&raw_text, MAX_PI_FIELD_BYTES);
            if text_truncated {
                parsed.truncated = true;
            }
            (role.to_string(), bounded_text, tools)
        });

        let idx = parsed.records.len();
        if let Some(id) = entry_id.as_ref() {
            parsed.by_id.insert(id.clone(), idx);
            parsed.last_id = Some(id.clone());
        }
        parsed.records.push(ParsedPiNode {
            entry_id,
            parent_id,
            timestamp_ms,
            message,
        });
    }
    Ok(parsed)
}

/// Walks `parentId` pointers from the active leaf to root to recover chronological branch indices.
fn resolve_pi_active_branch_indices(parsed: &ParsedPiTreeFile) -> Vec<usize> {
    let Some(leaf) = parsed
        .explicit_leaf
        .as_ref()
        .or(parsed.last_id.as_ref())
        .filter(|id| parsed.by_id.contains_key(*id))
        .cloned()
    else {
        return (0..parsed.records.len()).collect();
    };
    let mut chain = Vec::new();
    let mut visited = HashSet::new();
    let mut cursor = Some(leaf);
    while let Some(id) = cursor {
        if !visited.insert(id.clone()) {
            break;
        }
        let Some(&idx) = parsed.by_id.get(&id) else {
            break;
        };
        chain.push(idx);
        cursor = parsed.records[idx].parent_id.clone();
    }
    chain.reverse();
    chain
}

/// Projects ordered lightweight Pi nodes into normalized user/assistant `ImportedTurnRecord` pairs.
fn build_pi_imported_turns(
    records: &[ParsedPiNode],
    ordered_indices: &[usize],
) -> (Vec<ImportedTurnRecord>, bool) {
    let mut turns: Vec<ImportedTurnRecord> = Vec::new();
    let mut current: Option<ImportedTurnRecord> = None;
    let mut truncated = false;

    for &idx in ordered_indices {
        let node = &records[idx];
        let Some((role, text, tools)) = node.message.as_ref() else {
            continue;
        };
        let entry_id = node.entry_id.clone();
        let ts = node.timestamp_ms;

        if role.eq_ignore_ascii_case("user") {
            if text.is_empty() {
                continue;
            }
            if let Some(prev) = current.take() {
                turns.push(prev);
            }
            current = Some(ImportedTurnRecord {
                prompt: text.clone(),
                response: String::new(),
                tool_summaries: Vec::new(),
                native_turn_ref: entry_id,
                started_at: ts,
                completed_at: ts,
            });
        } else if role.eq_ignore_ascii_case("assistant") && (!text.is_empty() || !tools.is_empty())
        {
            let turn = current.get_or_insert_with(|| ImportedTurnRecord {
                prompt: String::new(),
                response: String::new(),
                tool_summaries: Vec::new(),
                native_turn_ref: entry_id.clone(),
                started_at: ts,
                completed_at: ts,
            });
            if !text.is_empty() {
                if !turn.response.is_empty() {
                    turn.response.push_str("\n\n");
                }
                turn.response.push_str(text);
                if turn.response.len() > MAX_PI_FIELD_BYTES {
                    let (bounded, did_truncate) =
                        truncate_to_utf8_byte_budget(&turn.response, MAX_PI_FIELD_BYTES);
                    turn.response = bounded;
                    truncated |= did_truncate;
                }
            }
            turn.tool_summaries.extend(tools.iter().cloned());
            if entry_id.is_some() {
                turn.native_turn_ref = entry_id;
            }
            if ts.is_some() {
                turn.completed_at = ts;
            }
        }
    }
    if let Some(last) = current {
        turns.push(last);
    }
    (turns, truncated)
}

/// Parses a Pi tree-structured `.jsonl` file, walking from the active leaf back to root along `parentId`.
pub(crate) fn parse_pi_tree_jsonl_history(
    path: &Path,
    native_session: &str,
    deadline: Instant,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let parsed = read_pi_tree_records(path, deadline)?;
    let ordered_indices = resolve_pi_active_branch_indices(&parsed);
    let (turns, response_truncated) = build_pi_imported_turns(&parsed.records, &ordered_indices);
    let title = parsed.title.or_else(|| {
        turns
            .first()
            .and_then(|turn| sessions::compact_preview(&turn.prompt, 96))
    });

    Ok(NativeSessionHistory {
        native_session: native_session.to_string(),
        title,
        workspace_path: parsed.workspace_path.map(PathBuf::from),
        turns,
        truncated: parsed.truncated || response_truncated,
        omitted_turns: 0,
        source_permission_mode: None,
    })
}

/// Extracts `(role, text, tool_summaries)` from one Pi JSONL message entry, skipping `toolResult` records.
fn extract_pi_message_record(record: &Value) -> Option<(&str, String, Vec<ImportedToolSummary>)> {
    let message = record.get("message").unwrap_or(record);
    let role = message.get("role").and_then(Value::as_str)?;
    if role.eq_ignore_ascii_case("toolResult") || role.eq_ignore_ascii_case("tool") {
        return None;
    }
    let content = message.get("content")?;
    let mut text_parts: Vec<String> = Vec::new();
    let mut tools: Vec<ImportedToolSummary> = Vec::new();

    if let Some(text) = content.as_str() {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            text_parts.push(trimmed.to_string());
        }
    } else if let Some(blocks) = content.as_array() {
        for block in blocks {
            let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
            if block_type == "text" {
                if let Some(text) = block
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    text_parts.push(text.to_string());
                }
            } else if block_type == "toolCall" || block_type == "tool_use" {
                let tool_name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool")
                    .to_string();
                let args = block.get("arguments").or_else(|| block.get("input"));
                let detail = args
                    .and_then(|v| {
                        v.get("command")
                            .or_else(|| v.get("path"))
                            .or_else(|| v.get("file_path"))
                            .or_else(|| v.get("pattern"))
                    })
                    .and_then(Value::as_str)
                    .and_then(|s| sessions::compact_preview(s, 120));
                let title = match &detail {
                    Some(d) => format!("{tool_name}: {d}"),
                    None => tool_name.clone(),
                };
                tools.push(ImportedToolSummary {
                    tool_name,
                    title,
                    summary: detail,
                });
            }
        }
    }

    Some((role, text_parts.join("\n"), tools))
}
