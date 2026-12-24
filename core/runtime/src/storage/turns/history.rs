//! Bounded cursor-based thread history pagination and target-turn anchor window queries.
//! Enforces dual per-page bounds (<= 200 turns and <= 2 MiB serialized JSON bytes) while always
//! admitting at least one full turn so oversized turns never deadlock pagination.

use std::collections::HashMap;

use pamu_provider_api::InteractionRequest;
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{HistoryPageDirection, ThreadHistoryPage, ThreadSnapshot, Turn, TurnItem},
    storage::Store,
    turn::{hydrate_turn_items, project_item_for_snapshot},
};

use super::records::{TURN_COLUMNS, read_turn};

/// Maximum number of turns returned in one snapshot or history page.
pub const HISTORY_PAGE_MAX_TURNS: usize = 200;

/// Maximum serialized JSON byte budget for one snapshot or history page (2 MiB).
pub const HISTORY_PAGE_MAX_BYTES: usize = 2 * 1024 * 1024;

/// Maximum accepted byte length for an opaque pagination cursor string.
const MAX_HISTORY_CURSOR_LEN: usize = 128;

/// Prefix identifying version-1 opaque history cursors (`v1:<ordinal>:<turn_uuid>`).
const HISTORY_CURSOR_PREFIX: &str = "v1:";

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
    if raw.is_empty() || raw.len() > MAX_HISTORY_CURSOR_LEN {
        return Err(RuntimeError::Storage(
            crate::error::StorageError::InvalidHistoryCursor,
        ));
    }
    let rest = raw
        .strip_prefix(HISTORY_CURSOR_PREFIX)
        .ok_or(RuntimeError::Storage(
            crate::error::StorageError::InvalidHistoryCursor,
        ))?;
    let (ordinal_raw, turn_id_raw) = rest.split_once(':').ok_or(RuntimeError::Storage(
        crate::error::StorageError::InvalidHistoryCursor,
    ))?;
    let ordinal: i64 = ordinal_raw
        .parse()
        .map_err(|_| RuntimeError::Storage(crate::error::StorageError::InvalidHistoryCursor))?;
    if ordinal <= 0 {
        return Err(RuntimeError::Storage(
            crate::error::StorageError::InvalidHistoryCursor,
        ));
    }
    let turn_id = Uuid::parse_str(turn_id_raw)
        .map_err(|_| RuntimeError::Storage(crate::error::StorageError::InvalidHistoryCursor))?;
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

/// Returns the serialized UTF-8 JSON byte footprint of one turn for page budget enforcement.
fn encoded_turn_bytes(turn: &Turn) -> usize {
    serde_json::to_vec(turn)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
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

        let max_turns = policy.max_turns.max(1);
        let limit = (max_turns + 1) as i64;
        let raw_desc = self.load_raw_turns(thread_id, TurnScanOrder::Desc, None, limit)?;
        let candidates_desc = self.hydrate_turns_with_ordinal(thread_id, seq, raw_desc, live)?;

        let (selected, has_more_history) = select_bounded_turns(candidates_desc, policy, true);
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

        let max_turns = policy.max_turns.max(1);
        let limit = (max_turns + 1) as i64;
        let (scan_order, reverse) = match direction {
            HistoryPageDirection::Older => (TurnScanOrder::Desc, true),
            HistoryPageDirection::Newer => (TurnScanOrder::Asc, false),
        };

        let raw_turns = self.load_raw_turns(thread_id, scan_order, Some(boundary), limit)?;
        let candidates = self.hydrate_turns_with_ordinal(thread_id, db_seq, raw_turns, live)?;
        let (selected, has_more_in_scan) = select_bounded_turns(candidates, policy, reverse);

        let (older_cursor, has_more_history, newer_cursor, has_newer_history) = match direction {
            HistoryPageDirection::Older => {
                let older_cursor = encode_edge_cursor(selected.first(), has_more_in_scan);
                let has_newer = match selected.last() {
                    Some((last_ordinal, last_turn)) => self.exists_turn_beyond(
                        thread_id,
                        HistoryCursor {
                            ordinal: *last_ordinal,
                            turn_id: last_turn.id,
                        },
                        TurnScanOrder::Asc,
                    )?,
                    None => false,
                };
                let newer_cursor = encode_edge_cursor(selected.last(), has_newer);
                (older_cursor, has_more_in_scan, newer_cursor, has_newer)
            }
            HistoryPageDirection::Newer => {
                let newer_cursor = encode_edge_cursor(selected.last(), has_more_in_scan);
                let has_older = match selected.first() {
                    Some((first_ordinal, first_turn)) => self.exists_turn_beyond(
                        thread_id,
                        HistoryCursor {
                            ordinal: *first_ordinal,
                            turn_id: first_turn.id,
                        },
                        TurnScanOrder::Desc,
                    )?,
                    None => false,
                };
                let older_cursor = encode_edge_cursor(selected.first(), has_older);
                (older_cursor, has_older, newer_cursor, has_more_in_scan)
            }
        };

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
        let max_turns = policy.max_turns.max(1);
        let side_limit = max_turns as i64;
        let before_raw = self.load_raw_turns(
            thread_id,
            TurnScanOrder::Desc,
            Some(target_boundary),
            side_limit,
        )?;
        let after_raw = self.load_raw_turns(
            thread_id,
            TurnScanOrder::Asc,
            Some(target_boundary),
            side_limit,
        )?;

        let before_len = before_raw.len();
        let mut combined = Vec::with_capacity(1 + before_len + after_raw.len());
        combined.push((target_ordinal, target_raw));
        combined.extend(before_raw);
        combined.extend(after_raw);

        let mut hydrated = self.hydrate_turns_with_ordinal(thread_id, db_seq, combined, live)?;
        let target = hydrated.remove(0);
        let after_hydrated = hydrated.split_off(before_len);
        let before_hydrated = hydrated;

        let (window, has_more_history, has_newer_history) =
            build_anchor_window(target, before_hydrated, after_hydrated, policy);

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

    /// Loads up to `limit` turns ordered via `idx_turns_thread_ordinal`, optionally bounded by `(ordinal, id)`.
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
                     WHERE thread_id = ? AND (ordinal {cmp_op} ? OR (ordinal = ? AND id {cmp_op} ?))
                     ORDER BY ordinal {order_sql}, id {order_sql}
                     LIMIT ?"
                );
                let mut stmt = self.connection.prepare_cached(&sql)?;
                stmt.query_map(
                    params![
                        thread_id,
                        bound.ordinal,
                        bound.ordinal,
                        bound.turn_id,
                        limit
                    ],
                    |row| Ok((row.get(0)?, read_turn(row)?)),
                )?
                .collect::<Result<Vec<_>, _>>()?
            }
            None => {
                let sql = format!(
                    "SELECT ordinal, {TURN_COLUMNS}
                     FROM turns
                     WHERE thread_id = ?
                     ORDER BY ordinal {order_sql}, id {order_sql}
                     LIMIT ?"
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
             WHERE thread_id = ? AND (ordinal {cmp_op} ? OR (ordinal = ? AND id {cmp_op} ?))
             LIMIT 1"
        );
        let mut stmt = self.connection.prepare_cached(&sql)?;
        let found: Option<i64> = stmt
            .query_row(
                params![
                    thread_id,
                    boundary.ordinal,
                    boundary.ordinal,
                    boundary.turn_id
                ],
                |row| row.get(0),
            )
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
        let mut items_by_turn = self.load_projected_items_for_turns(thread_id, &turn_ids)?;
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

    /// Loads and snapshot-projects `turn_items` exclusively for the requested turn identifiers.
    fn load_projected_items_for_turns(
        &self,
        thread_id: Uuid,
        turn_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, Vec<TurnItem>>, RuntimeError> {
        let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
        if turn_ids.is_empty() {
            return Ok(items_by_turn);
        }

        // Chunk `IN (...)` clauses to stay well below SQLite's parameter limit even for wide anchor windows.
        for chunk in turn_ids.chunks(250) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT turn_id, payload_json FROM turn_items
                 WHERE thread_id = ? AND turn_id IN ({placeholders})
                 ORDER BY turn_id, ordinal ASC"
            );
            let mut stmt = self.connection.prepare(&sql)?;
            let mut param_refs: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() + 1);
            param_refs.push(&thread_id);
            for turn_id in chunk {
                param_refs.push(turn_id);
            }
            let rows = stmt.query_map(param_refs.as_slice(), |row| {
                let turn_id: Uuid = row.get(0)?;
                let payload_json: String = row.get(1)?;
                let item: TurnItem = serde_json::from_str(&payload_json)
                    .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
                Ok((turn_id, item))
            })?;
            for row in rows {
                let (turn_id, item) = row?;
                items_by_turn
                    .entry(turn_id)
                    .or_default()
                    .push(project_item_for_snapshot(&item, false));
            }
        }
        Ok(items_by_turn)
    }
}

/// Expands a chronological window symmetrically around `target` under dual turn-count and byte budgets.
fn build_anchor_window(
    target: (i64, Turn),
    before_hydrated: Vec<(i64, Turn)>,
    after_hydrated: Vec<(i64, Turn)>,
    policy: HistoryPagePolicy,
) -> (Vec<(i64, Turn)>, bool, bool) {
    let max_turns = policy.max_turns.max(1);
    // Always admit the target turn first so oversized turns remain reachable without deadlocking.
    let mut used_bytes = encoded_turn_bytes(&target.1);
    let mut selected_count = 1usize;
    let mut before_selected: Vec<(i64, Turn)> = Vec::new();
    let mut after_selected: Vec<(i64, Turn)> = Vec::new();

    let mut before_iter = before_hydrated.into_iter().peekable();
    let mut after_iter = after_hydrated.into_iter().peekable();
    let mut can_expand_before = before_iter.peek().is_some();
    let mut can_expand_after = after_iter.peek().is_some();

    while selected_count < max_turns && (can_expand_before || can_expand_after) {
        if can_expand_before {
            can_expand_before = try_expand_anchor_side(
                &mut before_iter,
                &mut before_selected,
                &mut used_bytes,
                &mut selected_count,
                policy.max_encoded_bytes,
            );
        }
        if selected_count >= max_turns {
            break;
        }
        if can_expand_after {
            can_expand_after = try_expand_anchor_side(
                &mut after_iter,
                &mut after_selected,
                &mut used_bytes,
                &mut selected_count,
                policy.max_encoded_bytes,
            );
        }
    }

    // Because side_limit == max_turns and target consumed 1 slot, any remaining item on either iterator means more history exists in that direction.
    let has_more_history = before_iter.peek().is_some();
    let has_newer_history = after_iter.peek().is_some();

    before_selected.reverse();
    let mut window = Vec::with_capacity(selected_count);
    window.extend(before_selected);
    window.push(target);
    window.extend(after_selected);
    (window, has_more_history, has_newer_history)
}

/// Admits the next turn from one anchor-expansion side if it fits inside `max_encoded_bytes`.
fn try_expand_anchor_side(
    iter: &mut std::iter::Peekable<std::vec::IntoIter<(i64, Turn)>>,
    selected: &mut Vec<(i64, Turn)>,
    used_bytes: &mut usize,
    selected_count: &mut usize,
    max_encoded_bytes: usize,
) -> bool {
    let Some((_, candidate)) = iter.peek() else {
        return false;
    };
    let bytes = encoded_turn_bytes(candidate);
    if used_bytes.saturating_add(bytes) > max_encoded_bytes {
        return false;
    }
    *used_bytes = used_bytes.saturating_add(bytes);
    *selected_count += 1;
    if let Some(item) = iter.next() {
        selected.push(item);
    }
    iter.peek().is_some()
}

/// Selects a bounded chronological page from ordered candidates under turn-count and byte budgets,
/// always admitting at least one full turn when non-empty and reversing into chronological order when `reverse` is true.
fn select_bounded_turns(
    candidates: Vec<(i64, Turn)>,
    policy: HistoryPagePolicy,
    reverse: bool,
) -> (Vec<(i64, Turn)>, bool) {
    let total_candidates = candidates.len();
    if total_candidates == 0 {
        return (Vec::new(), false);
    }

    let max_turns = policy.max_turns.max(1);
    let mut selected = Vec::with_capacity(total_candidates.min(max_turns));
    let mut used_bytes = 0usize;

    for (ordinal, turn) in candidates {
        if !selected.is_empty() && selected.len() >= max_turns {
            break;
        }
        let turn_bytes = encoded_turn_bytes(&turn);
        if !selected.is_empty() && used_bytes.saturating_add(turn_bytes) > policy.max_encoded_bytes
        {
            break;
        }
        used_bytes = used_bytes.saturating_add(turn_bytes);
        selected.push((ordinal, turn));
    }

    let has_more = selected.len() < total_candidates;
    if reverse {
        selected.reverse();
    }
    (selected, has_more)
}
