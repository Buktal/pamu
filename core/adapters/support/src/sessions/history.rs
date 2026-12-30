//! Bounded local JSONL history tail reader and streaming `ImportedHistoryCollector` enforcing
//! ADR 0014 turn, per-field, per-turn tool, and cumulative UTF-8 byte caps.

use std::{
    collections::VecDeque,
    fs::File,
    io::{self, BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, MAX_IMPORTED_TOOLS_PER_TURN,
    NATIVE_SESSION_IMPORT_MAX_BYTES, NATIVE_SESSION_IMPORT_MAX_TURNS, NativeSessionHistory,
    PermissionMode, clamp_imported_turn_to_bytes, imported_turn_utf8_bytes,
};

use super::scan::compact_preview;

/// Single-source read-side history turn budget (200 turns, ADR 0014).
pub const DEFAULT_IMPORT_MAX_TURNS: usize = NATIVE_SESSION_IMPORT_MAX_TURNS;

/// Single-source read-side history cumulative UTF-8 byte budget (4 MiB, ADR 0014).
pub const DEFAULT_IMPORT_MAX_BYTES: usize = NATIVE_SESSION_IMPORT_MAX_BYTES;

/// Default per-field UTF-8 byte cap retained when accumulating imported prompt/response text (64 KiB).
pub const DEFAULT_IMPORT_FIELD_MAX_BYTES: usize = 64 * 1024;

/// Safety ceiling on bytes read from a single local JSONL history file (32 MiB) so runaway logs
/// cannot exhaust memory before runtime 200-turn / 4 MiB truncation runs.
pub const MAX_LOCAL_HISTORY_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Maximum parsed lines retained from one local JSONL history file as a secondary memory bound.
pub const MAX_LOCAL_HISTORY_LINES: usize = 50_000;

/// Opens a local JSONL transcript bounded to its trailing `MAX_LOCAL_HISTORY_FILE_BYTES` window.
/// Returns `(reader, skipped_leading_bytes)` so callers mark `truncated = true` when large files clip.
pub fn open_bounded_jsonl_tail(path: &Path) -> io::Result<(BufReader<File>, bool)> {
    let mut file = File::open(path)?;
    let file_len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if file_len <= MAX_LOCAL_HISTORY_FILE_BYTES {
        return Ok((BufReader::new(file), false));
    }
    file.seek(SeekFrom::Start(file_len - MAX_LOCAL_HISTORY_FILE_BYTES))?;
    let mut reader = BufReader::new(file);
    // Discard the partial first line after seeking into the middle of the file.
    let mut discard = Vec::new();
    let _ = reader.read_until(b'\n', &mut discard)?;
    Ok((reader, true))
}

/// Streaming bounded accumulator normalizing replayed chunks, whole messages, or pre-grouped
/// turns into `NativeSessionHistory` while enforcing ADR 0014 caps: 200 turns, 64 KiB per
/// prompt/response field, 64 tool summaries per turn, and 4 MiB cumulative UTF-8 bytes.
pub struct ImportedHistoryCollector {
    turns: VecDeque<ImportedTurnRecord>,
    retained_bytes: usize,
    current: Option<ImportedTurnRecord>,
    in_assistant_phase: bool,
    first_title: Option<String>,
    truncated: bool,
    omitted_turns: u32,
    max_turns: usize,
    max_field_bytes: usize,
    max_total_bytes: usize,
}

impl Default for ImportedHistoryCollector {
    /// Creates a collector governed by the ADR 0014 production bounds (200 turns / 64 KiB / 4 MiB).
    fn default() -> Self {
        Self::new()
    }
}

impl ImportedHistoryCollector {
    /// Creates a collector enforcing default ADR 0014 import caps.
    pub fn new() -> Self {
        Self::with_limits(
            DEFAULT_IMPORT_MAX_TURNS,
            DEFAULT_IMPORT_FIELD_MAX_BYTES,
            DEFAULT_IMPORT_MAX_BYTES,
        )
    }

    /// Creates a collector with explicit turn, per-field UTF-8 byte, and cumulative UTF-8 byte bounds.
    pub fn with_limits(max_turns: usize, max_field_bytes: usize, max_total_bytes: usize) -> Self {
        Self {
            turns: VecDeque::new(),
            retained_bytes: 0,
            current: None,
            in_assistant_phase: false,
            first_title: None,
            truncated: false,
            omitted_turns: 0,
            max_turns,
            max_field_bytes,
            max_total_bytes,
        }
    }

    /// Appends one streaming user text chunk, committing the prior turn when transitioning from assistant output.
    pub fn push_user_chunk(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.in_assistant_phase
            && let Some(prev) = self.current.take()
        {
            self.commit_turn(prev);
            self.in_assistant_phase = false;
        }
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if append_capped_field(&mut turn.prompt, text, self.max_field_bytes) {
            self.truncated = true;
        }
    }

    /// Appends one streaming assistant text chunk onto the active turn.
    pub fn push_assistant_chunk(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if append_capped_field(&mut turn.response, text, self.max_field_bytes) {
            self.truncated = true;
        }
    }

    /// Records one tool summary onto the active turn, capping per-turn entries at `MAX_IMPORTED_TOOLS_PER_TURN`.
    pub fn push_tool_summary(&mut self, tool: ImportedToolSummary) {
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(empty_imported_turn);
        if turn.tool_summaries.len() >= MAX_IMPORTED_TOOLS_PER_TURN {
            self.truncated = true;
            return;
        }
        turn.tool_summaries.push(tool);
    }

    /// Starts a new turn from one whole user message, flushing any previously open turn.
    pub fn push_user_message(
        &mut self,
        prompt: &str,
        native_turn_ref: Option<String>,
        ts: Option<i64>,
    ) {
        if prompt.is_empty() {
            return;
        }
        if let Some(prev) = self.current.take() {
            self.commit_turn(prev);
        }
        let mut bounded_prompt = String::new();
        if append_capped_field(&mut bounded_prompt, prompt, self.max_field_bytes) {
            self.truncated = true;
        }
        self.in_assistant_phase = false;
        self.current = Some(ImportedTurnRecord {
            prompt: bounded_prompt,
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref,
            started_at: ts,
            completed_at: ts,
        });
    }

    /// Appends one whole assistant message and its tool summaries onto the active turn.
    pub fn push_assistant_message(
        &mut self,
        text: &str,
        tools: Vec<ImportedToolSummary>,
        native_turn_ref: Option<String>,
        ts: Option<i64>,
        update_ref: bool,
    ) {
        if text.is_empty() && tools.is_empty() {
            return;
        }
        self.in_assistant_phase = true;
        let turn = self.current.get_or_insert_with(|| ImportedTurnRecord {
            prompt: String::new(),
            response: String::new(),
            tool_summaries: Vec::new(),
            native_turn_ref: native_turn_ref.clone(),
            started_at: ts,
            completed_at: ts,
        });
        if !text.is_empty() {
            if !turn.response.is_empty()
                && append_capped_field(&mut turn.response, "\n\n", self.max_field_bytes)
            {
                self.truncated = true;
            }
            if append_capped_field(&mut turn.response, text, self.max_field_bytes) {
                self.truncated = true;
            }
        }
        for tool in tools {
            if turn.tool_summaries.len() >= MAX_IMPORTED_TOOLS_PER_TURN {
                self.truncated = true;
                break;
            }
            turn.tool_summaries.push(tool);
        }
        if update_ref && native_turn_ref.is_some() {
            turn.native_turn_ref = native_turn_ref;
        }
        if ts.is_some() {
            turn.completed_at = ts;
        }
    }

    /// Pushes one pre-grouped turn after applying per-field and per-turn tool caps.
    pub fn push_turn(&mut self, mut turn: ImportedTurnRecord) {
        if let Some(prev) = self.current.take() {
            self.commit_turn(prev);
        }
        self.in_assistant_phase = false;
        if turn.prompt.len() > self.max_field_bytes {
            let cut = turn.prompt.floor_char_boundary(self.max_field_bytes);
            turn.prompt.truncate(cut);
            self.truncated = true;
        }
        if turn.response.len() > self.max_field_bytes {
            let cut = turn.response.floor_char_boundary(self.max_field_bytes);
            turn.response.truncate(cut);
            self.truncated = true;
        }
        if turn.tool_summaries.len() > MAX_IMPORTED_TOOLS_PER_TURN {
            turn.tool_summaries.truncate(MAX_IMPORTED_TOOLS_PER_TURN);
            self.truncated = true;
        }
        self.commit_turn(turn);
    }

    /// Finalizes accumulated entries directly into a bounded `NativeSessionHistory`.
    pub fn into_history(
        mut self,
        native_session_id: String,
        explicit_title: Option<String>,
        workspace_path: Option<PathBuf>,
        source_permission_mode: Option<PermissionMode>,
        upstream_truncated: bool,
    ) -> NativeSessionHistory {
        if let Some(last) = self.current.take() {
            self.commit_turn(last);
        }
        let turns: Vec<ImportedTurnRecord> = self.turns.into_iter().collect();
        let title = explicit_title.or(self.first_title).or_else(|| {
            turns
                .first()
                .and_then(|turn| compact_preview(&turn.prompt, 96))
        });
        NativeSessionHistory {
            native_session_id,
            title,
            workspace_path,
            turns,
            truncated: self.truncated || upstream_truncated,
            omitted_turns: self.omitted_turns,
            source_permission_mode,
        }
    }

    /// Normalizes one completed turn, locks the earliest user title, and evicts oldest turns
    /// to maintain `max_turns` and `max_total_bytes` on the fly.
    fn commit_turn(&mut self, mut turn: ImportedTurnRecord) {
        turn.prompt = turn.prompt.trim().to_string();
        turn.response = turn.response.trim().to_string();
        if turn.prompt.is_empty() && turn.response.is_empty() && turn.tool_summaries.is_empty() {
            return;
        }
        if self.first_title.is_none() {
            self.first_title = compact_preview(&turn.prompt, 96);
        }
        if self.max_turns == 0 || self.max_total_bytes == 0 {
            self.truncated = true;
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            return;
        }

        let mut cost = imported_turn_utf8_bytes(&turn);
        if cost > self.max_total_bytes {
            turn = clamp_imported_turn_to_bytes(turn, self.max_total_bytes);
            cost = imported_turn_utf8_bytes(&turn);
            self.truncated = true;
        }

        self.turns.push_back(turn);
        self.retained_bytes = self.retained_bytes.saturating_add(cost);
        while self.turns.len() > self.max_turns
            || (self.turns.len() > 1 && self.retained_bytes > self.max_total_bytes)
        {
            let Some(oldest) = self.turns.pop_front() else {
                break;
            };
            self.retained_bytes = self
                .retained_bytes
                .saturating_sub(imported_turn_utf8_bytes(&oldest));
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            self.truncated = true;
        }
    }
}

/// Appends `chunk` onto `target` up to `max_bytes` UTF-8 bytes and reports whether bytes were dropped.
fn append_capped_field(target: &mut String, chunk: &str, max_bytes: usize) -> bool {
    let before = target.len();
    crate::turn::append_bounded_utf8(target, chunk, max_bytes);
    target.len() - before < chunk.len()
}

/// Constructs an empty `ImportedTurnRecord` ready for streaming chunk accumulation.
fn empty_imported_turn() -> ImportedTurnRecord {
    ImportedTurnRecord {
        prompt: String::new(),
        response: String::new(),
        tool_summaries: Vec::new(),
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    }
}
