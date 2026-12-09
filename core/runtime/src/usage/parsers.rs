//! Format-specific parsers for incremental external local CLI session logs
//! (Claude Code, Codex, OpenCode 2.x, and Pi) producing normalized `NewUsageRecordInput` rows.

use std::path::Path;

use pamu_adapter_support::failure::parse_rfc3339_utc_ms;
use pamu_provider_api::UsageOrigin;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::storage::NewUsageRecordInput;

/// Per-file incremental parser state persisted inside `usage_scan_cursors.parser_state`
/// so Codex cumulative snapshots and observed session/model metadata survive across scans.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct FileParserState {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub codex_prev_input: u64,
    #[serde(default)]
    pub codex_prev_output: u64,
    #[serde(default)]
    pub codex_prev_cache_read: u64,
    #[serde(default)]
    pub codex_prev_cache_write: u64,
    #[serde(default)]
    pub codex_prev_reasoning: u64,
}

/// Parses an ISO timestamp or numeric epoch ms/s field into epoch milliseconds.
fn parse_timestamp_ms(val: &Value, fallback_ms: i64) -> i64 {
    if let Some(ms) = val.as_i64() {
        if ms >= 1_000_000_000_000 {
            return ms;
        }
        if ms >= 1_000_000_000 {
            return ms.saturating_mul(1_000);
        }
    }
    if let Some(s) = val.as_str()
        && let Some(ms) = parse_rfc3339_utc_ms(s)
    {
        return ms;
    }
    fallback_ms
}

/// Derives a fallback session identifier from a log file's stem.
fn fallback_session_id(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string()
}

/// Parses one JSONL line from a Claude Code session log (`~/.claude/projects/**/*.jsonl`).
pub(super) fn parse_claude_jsonl_line(
    line: &str,
    path: &Path,
    line_offset: u64,
    mtime_ms: i64,
    state: &mut FileParserState,
) -> Result<Option<NewUsageRecordInput>, ()> {
    let val: Value = serde_json::from_str(line).map_err(|_| ())?;
    if let Some(sid) = val["sessionId"].as_str().filter(|s| !s.is_empty()) {
        state.session_id = Some(sid.to_string());
    }
    if val["type"].as_str() != Some("assistant") {
        return Ok(None);
    }
    let message = &val["message"];
    let Some(usage) = message.get("usage").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let input = usage["input_tokens"].as_u64().unwrap_or(0);
    let output = usage["output_tokens"].as_u64().unwrap_or(0);
    let cache_read = usage["cache_read_input_tokens"].as_u64().unwrap_or(0);
    let cache_write = usage["cache_creation_input_tokens"].as_u64().unwrap_or(0);
    let reasoning = usage["thinking_tokens"]
        .as_u64()
        .or_else(|| usage["reasoning_tokens"].as_u64())
        .unwrap_or(0);
    let cost = val["costUSD"]
        .as_f64()
        .or_else(|| usage["costUSD"].as_f64())
        .filter(|c| c.is_finite() && *c > 0.0);
    if input + output + cache_read + cache_write + reasoning == 0 && cost.is_none() {
        return Ok(None);
    }
    let session = state
        .session_id
        .clone()
        .unwrap_or_else(|| fallback_session_id(path));
    let model = message["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let msg_id = val["requestId"]
        .as_str()
        .or_else(|| message["id"].as_str())
        .or_else(|| val["uuid"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("off-{line_offset}"));
    let ts = parse_timestamp_ms(&val["timestamp"], mtime_ms);
    Ok(Some(NewUsageRecordInput {
        dedup_key: format!("ext:claude:{session}:{msg_id}"),
        origin: UsageOrigin::ExternalCli,
        thread_id: None,
        thread_title_snapshot: None,
        turn_id: Some(msg_id),
        instance_id: None,
        provider: "claude".into(),
        native_session: Some(session),
        model_id: model,
        started_at: ts,
        completed_at: ts,
        duration_ms: None,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
        provider_reported_cost_usd: cost,
    }))
}

/// Computes non-overlapping 5-bucket Codex token deltas from a cumulative `total_token_usage` object.
fn extract_codex_token_delta(
    snap: &Value,
    state: &mut FileParserState,
) -> Option<(u64, u64, u64, u64, u64)> {
    let raw_in = snap["input_tokens"]
        .as_u64()
        .or_else(|| snap["inputTokens"].as_u64())
        .unwrap_or(0);
    let cache_read = snap["cached_input_tokens"]
        .as_u64()
        .or_else(|| snap["cachedInputTokens"].as_u64())
        .unwrap_or(0);
    let cache_write = snap["cache_write_input_tokens"]
        .as_u64()
        .or_else(|| snap["cacheWriteInputTokens"].as_u64())
        .unwrap_or(0);
    let raw_out = snap["output_tokens"]
        .as_u64()
        .or_else(|| snap["outputTokens"].as_u64())
        .unwrap_or(0);
    let reasoning = snap["reasoning_output_tokens"]
        .as_u64()
        .or_else(|| snap["reasoningOutputTokens"].as_u64())
        .unwrap_or(0);

    let curr_in = raw_in.saturating_sub(cache_read);
    let curr_out = raw_out.saturating_sub(reasoning);
    let deltas = (
        curr_in.saturating_sub(state.codex_prev_input),
        curr_out.saturating_sub(state.codex_prev_output),
        cache_read.saturating_sub(state.codex_prev_cache_read),
        cache_write.saturating_sub(state.codex_prev_cache_write),
        reasoning.saturating_sub(state.codex_prev_reasoning),
    );

    state.codex_prev_input = curr_in;
    state.codex_prev_output = curr_out;
    state.codex_prev_cache_read = cache_read;
    state.codex_prev_cache_write = cache_write;
    state.codex_prev_reasoning = reasoning;

    (deltas.0 + deltas.1 + deltas.2 + deltas.3 + deltas.4 > 0).then_some(deltas)
}

/// Parses one JSONL line from a Codex session log (`~/.codex/sessions/**/*.jsonl`).
/// Computes non-overlapping deltas from cumulative `info.total_token_usage` using `state`.
pub(super) fn parse_codex_jsonl_line(
    line: &str,
    path: &Path,
    line_offset: u64,
    mtime_ms: i64,
    state: &mut FileParserState,
) -> Result<Option<NewUsageRecordInput>, ()> {
    let val: Value = serde_json::from_str(line).map_err(|_| ())?;
    let entry_type = val["type"].as_str().unwrap_or_default();
    if entry_type == "session_meta" {
        if let Some(sid) = val["payload"]["id"]
            .as_str()
            .or_else(|| val["id"].as_str())
            .filter(|s| !s.is_empty())
        {
            state.session_id = Some(sid.to_string());
        }
        return Ok(None);
    }
    if entry_type == "turn_context" {
        if let Some(model) = val["payload"]["model"]
            .as_str()
            .or_else(|| val["model"].as_str())
            .filter(|s| !s.is_empty())
        {
            state.model_id = Some(model.to_string());
        }
        return Ok(None);
    }
    if entry_type != "event_msg" || val["payload"]["type"].as_str() != Some("token_count") {
        return Ok(None);
    }
    let info = &val["payload"]["info"];
    let Some(snap) = info
        .get("total_token_usage")
        .or_else(|| info.get("total"))
        .filter(|v| v.is_object())
    else {
        return Ok(None);
    };
    let Some((d_in, d_out, d_read, d_write, d_reason)) = extract_codex_token_delta(snap, state)
    else {
        return Ok(None);
    };
    let session = state
        .session_id
        .clone()
        .unwrap_or_else(|| fallback_session_id(path));
    let ts = parse_timestamp_ms(&val["timestamp"], mtime_ms);
    Ok(Some(NewUsageRecordInput {
        dedup_key: format!("ext:codex:{session}:off-{line_offset}"),
        origin: UsageOrigin::ExternalCli,
        thread_id: None,
        thread_title_snapshot: None,
        turn_id: None,
        instance_id: None,
        provider: "codex".into(),
        native_session: Some(session),
        model_id: state.model_id.clone(),
        started_at: ts,
        completed_at: ts,
        duration_ms: None,
        input_tokens: d_in,
        output_tokens: d_out,
        cache_read_tokens: d_read,
        cache_write_tokens: d_write,
        reasoning_tokens: d_reason,
        provider_reported_cost_usd: None,
    }))
}

/// Parses one JSONL line from a Pi session log (`~/.pi/agent/sessions/**/*.jsonl`).
pub(super) fn parse_pi_jsonl_line(
    line: &str,
    path: &Path,
    line_offset: u64,
    mtime_ms: i64,
    state: &mut FileParserState,
) -> Result<Option<NewUsageRecordInput>, ()> {
    let val: Value = serde_json::from_str(line).map_err(|_| ())?;
    if val["type"].as_str() == Some("session") {
        if let Some(sid) = val["id"].as_str().filter(|s| !s.is_empty()) {
            state.session_id = Some(sid.to_string());
        }
        return Ok(None);
    }
    if val["type"].as_str() != Some("message") {
        return Ok(None);
    }
    let msg = &val["message"];
    if msg["role"].as_str() != Some("assistant") {
        return Ok(None);
    }
    let Some(usage) = msg.get("usage").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let input = usage["input"].as_u64().unwrap_or(0);
    let output = usage["output"].as_u64().unwrap_or(0);
    let cache_read = usage["cacheRead"].as_u64().unwrap_or(0);
    let cache_write = usage["cacheWrite"].as_u64().unwrap_or(0);
    let reasoning = usage["reasoning"]
        .as_u64()
        .or_else(|| usage["thinking"].as_u64())
        .unwrap_or(0);
    let cost = usage["cost"]["total"]
        .as_f64()
        .or_else(|| usage["cost"].as_f64())
        .filter(|c| c.is_finite() && *c > 0.0);
    if input + output + cache_read + cache_write + reasoning == 0 && cost.is_none() {
        return Ok(None);
    }
    let session = state
        .session_id
        .clone()
        .unwrap_or_else(|| fallback_session_id(path));
    let model = msg["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let msg_id = val["id"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("off-{line_offset}"));
    let ts = parse_timestamp_ms(&val["timestamp"], mtime_ms);
    Ok(Some(NewUsageRecordInput {
        dedup_key: format!("ext:pi:{session}:{msg_id}"),
        origin: UsageOrigin::ExternalCli,
        thread_id: None,
        thread_title_snapshot: None,
        turn_id: Some(msg_id),
        instance_id: None,
        provider: "pi".into(),
        native_session: Some(session),
        model_id: model,
        started_at: ts,
        completed_at: ts,
        duration_ms: None,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
        provider_reported_cost_usd: cost,
    }))
}

/// Parses one OpenCode 2.x JSON message/step object into an optional `NewUsageRecordInput`.
fn parse_opencode_json_value(
    val: &Value,
    fallback_session: Option<&str>,
    fallback_msg_id: Option<&str>,
    path: &Path,
    mtime_ms: i64,
) -> Option<NewUsageRecordInput> {
    if let Some(role) = val["role"].as_str()
        && role != "assistant"
    {
        return None;
    }
    let tokens = val.get("tokens").filter(|v| v.is_object())?;
    let input = tokens["input"].as_u64().unwrap_or(0);
    let output = tokens["output"].as_u64().unwrap_or(0);
    let reasoning = tokens["reasoning"].as_u64().unwrap_or(0);
    let cache_read = tokens["cache"]["read"].as_u64().unwrap_or(0);
    let cache_write = tokens["cache"]["write"].as_u64().unwrap_or(0);
    let cost = val["cost"].as_f64().filter(|c| c.is_finite() && *c > 0.0);
    if input + output + reasoning + cache_read + cache_write == 0 && cost.is_none() {
        return None;
    }
    let session = val["sessionID"]
        .as_str()
        .or_else(|| val["sessionId"].as_str())
        .or(fallback_session)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback_session_id(path));
    let msg_id = val["id"]
        .as_str()
        .or(fallback_msg_id)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback_session_id(path));
    let model = val["modelID"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|m| {
            if let Some(prov) = val["providerID"].as_str().filter(|p| !p.is_empty())
                && !m.contains('/')
            {
                format!("{prov}/{m}")
            } else {
                m.to_string()
            }
        });
    let started = parse_timestamp_ms(&val["time"]["created"], mtime_ms);
    let completed = parse_timestamp_ms(&val["time"]["completed"], started);
    Some(NewUsageRecordInput {
        dedup_key: format!("ext:opencode:{session}:{msg_id}"),
        origin: UsageOrigin::ExternalCli,
        thread_id: None,
        thread_title_snapshot: None,
        turn_id: Some(msg_id),
        instance_id: None,
        provider: "opencode".into(),
        native_session: Some(session),
        model_id: model,
        started_at: started,
        completed_at: completed,
        duration_ms: (completed > started).then_some((completed - started) as u64),
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
        provider_reported_cost_usd: cost,
    })
}

/// Parses one OpenCode 2.x JSON message/step storage file into an optional `NewUsageRecordInput`.
pub(super) fn parse_opencode_json_file(
    bytes: &[u8],
    path: &Path,
    mtime_ms: i64,
) -> Result<Option<NewUsageRecordInput>, ()> {
    let val: Value = serde_json::from_slice(bytes).map_err(|_| ())?;
    Ok(parse_opencode_json_value(&val, None, None, path, mtime_ms))
}

/// Reads OpenCode 2.x local SQLite (`opencode.db`) message rows in read-only mode.
pub(super) fn parse_opencode_sqlite_db(
    path: &Path,
    mtime_ms: i64,
) -> (Vec<NewUsageRecordInput>, u64) {
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return (Vec::new(), 0);
    };
    let Ok(mut stmt) = conn.prepare("SELECT id, session_id, data FROM message") else {
        return (Vec::new(), 0);
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    }) else {
        return (Vec::new(), 0);
    };
    let mut records = Vec::new();
    let mut skipped = 0u64;
    for row in rows {
        let Ok((msg_id, session_id, data_raw)) = row else {
            skipped = skipped.saturating_add(1);
            continue;
        };
        match serde_json::from_str::<Value>(&data_raw) {
            Ok(val) => {
                if let Some(rec) = parse_opencode_json_value(
                    &val,
                    Some(&session_id),
                    Some(&msg_id),
                    path,
                    mtime_ms,
                ) {
                    records.push(rec);
                }
            }
            Err(_) => skipped = skipped.saturating_add(1),
        }
    }
    (records, skipped)
}
