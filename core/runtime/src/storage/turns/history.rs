//! Bounded cursor-based thread history pagination and target-turn anchor window queries.
//! Enforces dual per-page bounds (<= 200 turns and <= 2 MiB serialized JSON bytes) while always
//! admitting at least one full turn so oversized turns never deadlock pagination.

use std::collections::VecDeque;

use pamu_provider_api::InteractionRequest;
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{HistoryPageDirection, ThreadHistoryPage, ThreadSnapshot, Turn},
    storage::Store,
    turn::hydrate_turn_items,
};

use super::records::{TURN_COLUMNS, load_items_for_turn_ids, read_turn};

/// Maximum number of turns returned in one snapshot or history page.
pub const HISTORY_PAGE_MAX_TURNS: usize = 200;

/// Maximum serialized JSON byte budget for one snapshot or history page (2 MiB).
pub const HISTORY_PAGE_MAX_BYTES: usize = 2 * 1024 * 1024;

/// Fixed candidate batch size hydrated per SQLite round-trip during bounded history paging.
pub(in crate::storage) const HISTORY_HYDRATION_BATCH_SIZE: usize = 16;

/// Per-side candidate batch size for anchor-window expansion (both sides combined <= 1 page batch).
const ANCHOR_SIDE_HYDRATION_BATCH_SIZE: usize = HISTORY_HYDRATION_BATCH_SIZE / 2;

/// Maximum accepted byte length for an opaque pagination cursor string.
const MAX_HISTORY_CURSOR_LEN: usize = 128;

/// Prefix identifying version-1 opaque history cursors (`v1:<ordinal>:<turn_uuid>`).
const HISTORY_CURSOR_PREFIX: &str = "v1:";

/// `io::Write` sink counting serialized UTF-8 bytes without allocating a buffer.
struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    /// Accumulates written byte length directly without storing bytes.
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    /// No-op flush for the in-memory byte counter.
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Returns the exact UTF-8 JSON byte length of one `Turn` without heap allocation.
pub(in crate::storage) fn encoded_turn_bytes(turn: &Turn) -> usize {
    let mut counter = CountingWriter(0);
    match serde_json::to_writer(&mut counter, turn) {
        Ok(()) => counter.0,
        Err(_) => 0,
    }
}

/// Configurable dual upper bounds for history page selection.
/// Production callers use `Default` (200 turns / 2 MiB); tests may supply smaller bounds via `RuntimeOptions`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HistoryPagePolicy {
    pub max_turns: usize,
    pub max_encoded_bytes: usize,
}

impl Default for HistoryPagePolicy {
    /// Returns the production pagination limits (200 turns and 2 MiB encoded JSON budget).
    fn default() -> Self {
        Self {
            max_turns: HISTORY_PAGE_MAX_TURNS,
            max_encoded_bytes: HISTORY_PAGE_MAX_BYTES,
        }
    }
}

/// Decoded components of an opaque version-1 history cursor backed by `(ordinal, id)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HistoryCursor {
    ordinal: i64,
    turn_id: Uuid,
}

/// Encodes a turn's ordinal and UUID into a stable opaque cursor string.
fn encode_history_cursor(ordinal: i64, turn_id: Uuid) -> String {
    format!("{HISTORY_CURSOR_PREFIX}{ordinal}:{turn_id}")
}

/// Validates and decodes an opaque version-1 history cursor string.
fn decode_history_cursor(raw: &str) -> Result<HistoryCursor, RuntimeError> {
    let invalid = || RuntimeError::Storage(crate::error::StorageError::InvalidHistoryCursor);
    if raw.is_empty() || raw.len() > MAX_HISTORY_CURSOR_LEN {
        return Err(invalid());
    }
    let rest = raw
        .strip_prefix(HISTORY_CURSOR_PREFIX)
        .ok_or_else(invalid)?;
    let (ordinal_raw, turn_id_raw) = rest.split_once(':').ok_or_else(invalid)?;
    let ordinal: i64 = ordinal_raw.parse().map_err(|_| invalid())?;
    if ordinal <= 0 {
        return Err(invalid());
    }
    let turn_id = Uuid::parse_str(turn_id_raw).map_err(|_| invalid())?;
    Ok(HistoryCursor { ordinal, turn_id })
}

/// Ordering direction for bounded SQLite `turns` ordinal scans.
#[derive(Clone, Copy)]
enum TurnScanOrder {
    Desc,
    Asc,
}

/// Encodes an edge turn into an opaque cursor string when `has_more` indicates another page exists.
fn encode_edge_cursor(edge: Option<&(i64, Turn)>, has_more: bool) -> Option<String> {
    has_more
        .then(|| edge.map(|(ordinal, turn)| encode_history_cursor(*ordinal, turn.id)))
        .flatten()
}

/// Shared parameters for incremental batch page selection inside one WAL read snapshot.
#[derive(Clone, Copy)]
struct BatchPageQuery<'a> {
    thread_id: Uuid,
    db_seq: i64,
    scan_order: TurnScanOrder,
    initial_boundary: Option<HistoryCursor>,
    live: Option<LiveTurnOverlay<'a>>,
    policy: HistoryPagePolicy,
    reverse: bool,
}

/// Result of one incremental batch page selection.
struct SelectedBatchPage {
    turns: Vec<(i64, Turn)>,
    has_more: bool,
}

/// Result of one symmetric anchor-window expansion around a target turn.
struct ExpandedAnchorWindow {
    turns: Vec<(i64, Turn)>,
    has_more_history: bool,
    has_newer_history: bool,
}

/// Shared parameters for symmetric anchor-window side expansion inside one WAL read snapshot.
#[derive(Clone, Copy)]
struct AnchorExpandContext<'a> {
    thread_id: Uuid,
    db_seq: i64,
    live: Option<LiveTurnOverlay<'a>>,
    max_encoded_bytes: usize,
}

/// In-memory live active turn alongside the sequence number captured under the runtime mutex.
#[derive(Clone, Copy)]
pub(crate) struct LiveTurnOverlay<'a> {
    pub turn: &'a Turn,
    pub mem_seq: Option<i64>,
}

impl LiveTurnOverlay<'_> {
    /// Returns true unless persisted SQLite state has already advanced past `mem_seq`.
    fn allows_overlay(self, db_seq: i64) -> bool {
        self.mem_seq.is_none_or(|mem_seq| db_seq <= mem_seq)
    }
}

impl Store {
    /// Builds a bounded latest-page snapshot of a thread inside one WAL read snapshot, overlaying
    /// an optional live active turn only when `db_seq <= live.mem_seq` and persisted state is non-terminal.
    pub(crate) fn snapshot_page(
        &self,
        thread_id: Uuid,
        requests: Vec<InteractionRequest>,
        live: Option<LiveTurnOverlay<'_>>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadSnapshot, RuntimeError> {
        let _tx = self.read_tx()?;
        let thread = self.thread(thread_id)?;
        let seq = self.thread_seq(thread_id)?;
        let plan = self.thread_plan(thread_id)?;
        let total_turn_count = self.count_turns(thread_id)?;
        let (queued_followups, followup_pause_reason) = self.list_thread_followups(thread_id)?;

        let SelectedBatchPage {
            turns: selected,
            has_more: has_more_history,
        } = self.select_page_in_batches(BatchPageQuery {
            thread_id,
            db_seq: seq,
            scan_order: TurnScanOrder::Desc,
            initial_boundary: None,
            live,
            policy,
            reverse: true,
        })?;
        let older_cursor = encode_edge_cursor(selected.first(), has_more_history);

        let mut turns: Vec<Turn> = selected.into_iter().map(|(_, turn)| turn).collect();
        // If a live turn exists in memory before its SQLite row was queried, append it to keep live state visible.
        if let Some(overlay) = live
            && overlay.allows_overlay(seq)
            && !turns.iter().any(|turn| turn.id == overlay.turn.id)
        {
            turns.push(overlay.turn.clone());
        }

        Ok(ThreadSnapshot {
            thread,
            seq,
            turns,
            requests,
            plan,
            capabilities: None,
            notices: Vec::new(),
            compaction_starting: false,
            queued_followups,
            followup_pause_reason,
            pending_immediate_followup_id: None,
            older_cursor,
            has_more_history,
            total_turn_count,
        })
    }

    /// Loads one bounded page strictly older or newer than `cursor` inside a single WAL read snapshot.
    pub(crate) fn history_page(
        &self,
        thread_id: Uuid,
        cursor: &str,
        direction: HistoryPageDirection,
        seq: i64,
        live: Option<LiveTurnOverlay<'_>>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let _tx = self.read_tx()?;
        let _ = self.thread(thread_id)?;
        let db_seq = self.thread_seq(thread_id)?;
        let decoded = decode_history_cursor(cursor)?;
        let boundary = self.resolve_cursor_boundary(thread_id, decoded)?;
        let total_turn_count = self.count_turns(thread_id)?;

        let (scan_order, reverse) = match direction {
            HistoryPageDirection::Older => (TurnScanOrder::Desc, true),
            HistoryPageDirection::Newer => (TurnScanOrder::Asc, false),
        };
        let SelectedBatchPage {
            turns: selected,
            has_more: has_more_in_scan,
        } = self.select_page_in_batches(BatchPageQuery {
            thread_id,
            db_seq,
            scan_order,
            initial_boundary: Some(boundary),
            live,
            policy,
            reverse,
        })?;

        let (older_cursor, has_more_history, newer_cursor, has_newer_history) =
            self.resolve_page_edge_cursors(thread_id, direction, &selected, has_more_in_scan)?;

        Ok(ThreadHistoryPage {
            thread_id,
            seq: seq.max(db_seq),
            turns: selected.into_iter().map(|(_, turn)| turn).collect(),
            older_cursor,
            has_more_history,
            newer_cursor,
            has_newer_history,
            total_turn_count,
            anchor_turn_id: None,
        })
    }

    /// Loads a contiguous bounded history window centered on `target_turn_id` inside one WAL read snapshot.
    pub(crate) fn history_around_turn(
        &self,
        thread_id: Uuid,
        target_turn_id: Uuid,
        seq: i64,
        live: Option<LiveTurnOverlay<'_>>,
        policy: HistoryPagePolicy,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let _tx = self.read_tx()?;
        let _ = self.thread(thread_id)?;
        let db_seq = self.thread_seq(thread_id)?;
        let target_sql =
            format!("SELECT ordinal, {TURN_COLUMNS} FROM turns WHERE thread_id = ? AND id = ?");
        let mut target_stmt = self.connection.prepare_cached(&target_sql)?;
        let target_row: Option<(i64, Turn)> = target_stmt
            .query_row(params![thread_id, target_turn_id], |row| {
                Ok((row.get(0)?, read_turn(row)?))
            })
            .optional()?;
        let Some((target_ordinal, target_raw)) = target_row else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnNotFound,
            ));
        };

        let target_boundary = HistoryCursor {
            ordinal: target_ordinal,
            turn_id: target_turn_id,
        };
        let total_turn_count = self.count_turns(thread_id)?;
        let target = self
            .hydrate_turns_with_ordinal(
                thread_id,
                db_seq,
                vec![(target_ordinal, target_raw)],
                live,
            )?
            .pop()
            .expect("single target turn must hydrate");

        let ctx = AnchorExpandContext {
            thread_id,
            db_seq,
            live,
            max_encoded_bytes: policy.max_encoded_bytes,
        };
        let ExpandedAnchorWindow {
            turns: window,
            has_more_history,
            has_newer_history,
        } = self.expand_anchor_window(target, target_boundary, policy.max_turns.max(1), ctx)?;

        let older_cursor = encode_edge_cursor(window.first(), has_more_history);
        let newer_cursor = encode_edge_cursor(window.last(), has_newer_history);

        Ok(ThreadHistoryPage {
            thread_id,
            seq: seq.max(db_seq),
            turns: window.into_iter().map(|(_, turn)| turn).collect(),
            older_cursor,
            has_more_history,
            newer_cursor,
            has_newer_history,
            total_turn_count,
            anchor_turn_id: Some(target_turn_id),
        })
    }

    /// Computes both older and newer edge cursors for one directional history page.
    fn resolve_page_edge_cursors(
        &self,
        thread_id: Uuid,
        direction: HistoryPageDirection,
        selected: &[(i64, Turn)],
        has_more_in_scan: bool,
    ) -> Result<(Option<String>, bool, Option<String>, bool), RuntimeError> {
        let (has_older, has_newer) = match direction {
            HistoryPageDirection::Older => (
                has_more_in_scan,
                self.exists_turn_beyond_edge(thread_id, selected.last(), TurnScanOrder::Asc)?,
            ),
            HistoryPageDirection::Newer => (
                self.exists_turn_beyond_edge(thread_id, selected.first(), TurnScanOrder::Desc)?,
                has_more_in_scan,
            ),
        };
        Ok((
            encode_edge_cursor(selected.first(), has_older),
            has_older,
            encode_edge_cursor(selected.last(), has_newer),
            has_newer,
        ))
    }

    /// Returns whether any turn exists strictly beyond `edge` in `order`.
    fn exists_turn_beyond_edge(
        &self,
        thread_id: Uuid,
        edge: Option<&(i64, Turn)>,
        order: TurnScanOrder,
    ) -> Result<bool, RuntimeError> {
        match edge {
            Some((ordinal, turn)) => self.exists_turn_beyond(
                thread_id,
                HistoryCursor {
                    ordinal: *ordinal,
                    turn_id: turn.id,
                },
                order,
            ),
            None => Ok(false),
        }
    }

    /// Hydrates candidate turns in fixed-size batches and stops once turn or byte budgets fill.
    fn select_page_in_batches(
        &self,
        query: BatchPageQuery<'_>,
    ) -> Result<SelectedBatchPage, RuntimeError> {
        let max_turns = query.policy.max_turns.max(1);
        let mut selected: Vec<(i64, Turn)> = Vec::new();
        let mut used_bytes = 0usize;
        let mut boundary = query.initial_boundary;
        let mut has_unconsumed = false;
        let mut exhausted = false;

        while selected.len() < max_turns {
            let remaining_slots = max_turns - selected.len();
            let fetch_limit = remaining_slots.min(HISTORY_HYDRATION_BATCH_SIZE);
            let raw_batch = self.load_raw_turns(
                query.thread_id,
                query.scan_order,
                boundary,
                fetch_limit as i64,
            )?;
            if raw_batch.is_empty() {
                exhausted = true;
                break;
            }
            if raw_batch.len() < fetch_limit {
                exhausted = true;
            }
            if let Some((last_ordinal, last_turn)) = raw_batch.last() {
                boundary = Some(HistoryCursor {
                    ordinal: *last_ordinal,
                    turn_id: last_turn.id,
                });
            }

            let hydrated_batch = self.hydrate_turns_with_ordinal(
                query.thread_id,
                query.db_seq,
                raw_batch,
                query.live,
            )?;
            let mut stopped_on_budget = false;
            for (ordinal, turn) in hydrated_batch {
                let turn_bytes = encoded_turn_bytes(&turn);
                if !selected.is_empty()
                    && used_bytes.saturating_add(turn_bytes) > query.policy.max_encoded_bytes
                {
                    has_unconsumed = true;
                    stopped_on_budget = true;
                    break;
                }
                used_bytes = used_bytes.saturating_add(turn_bytes);
                selected.push((ordinal, turn));
                if selected.len() >= max_turns {
                    break;
                }
            }
            if stopped_on_budget || exhausted || used_bytes >= query.policy.max_encoded_bytes {
                break;
            }
        }

        let has_more = if has_unconsumed {
            true
        } else if exhausted {
            false
        } else {
            self.exists_turn_beyond_edge(query.thread_id, selected.last(), query.scan_order)?
        };

        if query.reverse {
            selected.reverse();
        }
        Ok(SelectedBatchPage {
            turns: selected,
            has_more,
        })
    }

    /// Expands a chronological window symmetrically around an already-hydrated `target` turn.
    fn expand_anchor_window(
        &self,
        target: (i64, Turn),
        target_boundary: HistoryCursor,
        max_turns: usize,
        ctx: AnchorExpandContext<'_>,
    ) -> Result<ExpandedAnchorWindow, RuntimeError> {
        // Always admit the target turn first so oversized turns remain reachable without deadlocking.
        let mut used_bytes = encoded_turn_bytes(&target.1);
        let mut selected_count = 1usize;
        let mut before_selected: Vec<(i64, Turn)> = Vec::new();
        let mut after_selected: Vec<(i64, Turn)> = Vec::new();
        let mut before_side = AnchorSideCursor::new(TurnScanOrder::Desc, target_boundary);
        let mut after_side = AnchorSideCursor::new(TurnScanOrder::Asc, target_boundary);

        let mut can_expand_before =
            selected_count < max_turns && used_bytes < ctx.max_encoded_bytes;
        let mut can_expand_after = can_expand_before;

        while selected_count < max_turns
            && used_bytes < ctx.max_encoded_bytes
            && (can_expand_before || can_expand_after)
        {
            if can_expand_before {
                let prev = before_selected.len();
                can_expand_before = before_side.try_expand(
                    self,
                    ctx,
                    max_turns - selected_count,
                    &mut before_selected,
                    &mut used_bytes,
                )?;
                selected_count += before_selected.len() - prev;
            }
            if selected_count >= max_turns || used_bytes >= ctx.max_encoded_bytes {
                break;
            }
            if can_expand_after {
                let prev = after_selected.len();
                can_expand_after = after_side.try_expand(
                    self,
                    ctx,
                    max_turns - selected_count,
                    &mut after_selected,
                    &mut used_bytes,
                )?;
                selected_count += after_selected.len() - prev;
            }
        }

        let has_more_history = before_side.has_more(self, ctx.thread_id)?;
        let has_newer_history = after_side.has_more(self, ctx.thread_id)?;

        before_selected.reverse();
        let mut window = Vec::with_capacity(selected_count);
        window.extend(before_selected);
        window.push(target);
        window.extend(after_selected);
        Ok(ExpandedAnchorWindow {
            turns: window,
            has_more_history,
            has_newer_history,
        })
    }

    /// Resolves a cursor's turn UUID to its persisted ordinal, falling back to the embedded ordinal if absent.
    fn resolve_cursor_boundary(
        &self,
        thread_id: Uuid,
        cursor: HistoryCursor,
    ) -> Result<HistoryCursor, RuntimeError> {
        let mut stmt = self
            .connection
            .prepare_cached("SELECT ordinal FROM turns WHERE thread_id = ? AND id = ?")?;
        let live_ordinal: Option<i64> = stmt
            .query_row(params![thread_id, cursor.turn_id], |row| row.get(0))
            .optional()?;
        Ok(HistoryCursor {
            ordinal: live_ordinal.unwrap_or(cursor.ordinal),
            turn_id: cursor.turn_id,
        })
    }

    /// Loads up to `limit` turns ordered via `UNIQUE (thread_id, ordinal)`, optionally bounded by `ordinal`.
    fn load_raw_turns(
        &self,
        thread_id: Uuid,
        order: TurnScanOrder,
        boundary: Option<HistoryCursor>,
        limit: i64,
    ) -> Result<Vec<(i64, Turn)>, RuntimeError> {
        let (cmp_op, order_sql) = match order {
            TurnScanOrder::Desc => ("<", "DESC"),
            TurnScanOrder::Asc => (">", "ASC"),
        };
        let rows = match boundary {
            Some(bound) => {
                let sql = format!(
                    "SELECT ordinal, {TURN_COLUMNS}
                     FROM turns
                     WHERE thread_id = ?1 AND ordinal {cmp_op} ?2
                     ORDER BY ordinal {order_sql}
                     LIMIT ?3"
                );
                let mut stmt = self.connection.prepare_cached(&sql)?;
                stmt.query_map(params![thread_id, bound.ordinal, limit], |row| {
                    Ok((row.get(0)?, read_turn(row)?))
                })?
                .collect::<Result<Vec<_>, _>>()?
            }
            None => {
                let sql = format!(
                    "SELECT ordinal, {TURN_COLUMNS}
                     FROM turns
                     WHERE thread_id = ?1
                     ORDER BY ordinal {order_sql}
                     LIMIT ?2"
                );
                let mut stmt = self.connection.prepare_cached(&sql)?;
                stmt.query_map(params![thread_id, limit], |row| {
                    Ok((row.get(0)?, read_turn(row)?))
                })?
                .collect::<Result<Vec<_>, _>>()?
            }
        };
        Ok(rows)
    }

    /// Returns whether any turn exists in `thread_id` strictly beyond `boundary` in `order`.
    fn exists_turn_beyond(
        &self,
        thread_id: Uuid,
        boundary: HistoryCursor,
        order: TurnScanOrder,
    ) -> Result<bool, RuntimeError> {
        let cmp_op = match order {
            TurnScanOrder::Desc => "<",
            TurnScanOrder::Asc => ">",
        };
        let sql = format!(
            "SELECT 1 FROM turns
             WHERE thread_id = ?1 AND ordinal {cmp_op} ?2
             LIMIT 1"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let found: Option<i64> = stmt
            .query_row(params![thread_id, boundary.ordinal], |row| row.get(0))
            .optional()?;
        Ok(found.is_some())
    }

    /// Hydrates only the candidate turn slice's projected `turn_items` and overlays `live` only
    /// when the persisted row is non-terminal and the database snapshot has not advanced past `live.mem_seq`.
    fn hydrate_turns_with_ordinal(
        &self,
        thread_id: Uuid,
        db_seq: i64,
        raw_turns: Vec<(i64, Turn)>,
        live: Option<LiveTurnOverlay<'_>>,
    ) -> Result<Vec<(i64, Turn)>, RuntimeError> {
        if raw_turns.is_empty() {
            return Ok(Vec::new());
        }

        let live_turn = live
            .filter(|overlay| overlay.allows_overlay(db_seq))
            .map(|overlay| overlay.turn);
        let turn_ids: Vec<Uuid> = raw_turns.iter().map(|(_, turn)| turn.id).collect();
        let mut items_by_turn = load_items_for_turn_ids(&self.connection, &turn_ids, true)?;
        let mut checkpoints_by_turn = self.load_turn_checkpoint_summaries(thread_id, &turn_ids)?;

        Ok(raw_turns
            .into_iter()
            .map(|(ordinal, mut turn)| {
                let checkpoint = checkpoints_by_turn.remove(&turn.id).map(Box::new);
                if !turn.status.is_terminal()
                    && let Some(live) = live_turn
                    && live.id == turn.id
                {
                    let mut live_clone = live.clone();
                    if live_clone.checkpoint.is_none() {
                        live_clone.checkpoint = checkpoint;
                    }
                    return (ordinal, live_clone);
                }
                let items = items_by_turn.remove(&turn.id).unwrap_or_default();
                hydrate_turn_items(&mut turn, items);
                turn.checkpoint = checkpoint;
                (ordinal, turn)
            })
            .collect())
    }
}

/// Buffered incremental cursor hydrating one side (`Desc` older or `Asc` newer) of an anchor window.
struct AnchorSideCursor {
    order: TurnScanOrder,
    boundary: HistoryCursor,
    buffer: VecDeque<(i64, Turn)>,
    exhausted: bool,
}

impl AnchorSideCursor {
    /// Creates an empty side cursor starting strictly beyond `target_boundary` in `order`.
    fn new(order: TurnScanOrder, target_boundary: HistoryCursor) -> Self {
        Self {
            order,
            boundary: target_boundary,
            buffer: VecDeque::new(),
            exhausted: false,
        }
    }

    /// Admits the next turn from this side if it fits inside `ctx.max_encoded_bytes`, hydrating a small batch on demand.
    fn try_expand(
        &mut self,
        store: &Store,
        ctx: AnchorExpandContext<'_>,
        remaining_slots: usize,
        selected: &mut Vec<(i64, Turn)>,
        used_bytes: &mut usize,
    ) -> Result<bool, RuntimeError> {
        if self.buffer.is_empty() {
            if self.exhausted || remaining_slots == 0 {
                return Ok(false);
            }
            let fetch_limit = remaining_slots.min(ANCHOR_SIDE_HYDRATION_BATCH_SIZE);
            let raw_batch = store.load_raw_turns(
                ctx.thread_id,
                self.order,
                Some(self.boundary),
                fetch_limit as i64,
            )?;
            if raw_batch.len() < fetch_limit {
                self.exhausted = true;
            }
            if let Some((last_ordinal, last_turn)) = raw_batch.last() {
                self.boundary = HistoryCursor {
                    ordinal: *last_ordinal,
                    turn_id: last_turn.id,
                };
            }
            if raw_batch.is_empty() {
                return Ok(false);
            }
            let hydrated =
                store.hydrate_turns_with_ordinal(ctx.thread_id, ctx.db_seq, raw_batch, ctx.live)?;
            self.buffer.extend(hydrated);
        }

        let Some((_, candidate)) = self.buffer.front() else {
            return Ok(false);
        };
        let bytes = encoded_turn_bytes(candidate);
        if used_bytes.saturating_add(bytes) > ctx.max_encoded_bytes {
            return Ok(false);
        }
        *used_bytes = used_bytes.saturating_add(bytes);
        if let Some(item) = self.buffer.pop_front() {
            selected.push(item);
        }
        Ok(!self.buffer.is_empty() || !self.exhausted)
    }

    /// Returns whether additional turns exist beyond the admitted window on this side without hydrating another batch.
    fn has_more(&self, store: &Store, thread_id: Uuid) -> Result<bool, RuntimeError> {
        if !self.buffer.is_empty() {
            return Ok(true);
        }
        if self.exhausted {
            return Ok(false);
        }
        store.exists_turn_beyond(thread_id, self.boundary, self.order)
    }
}
