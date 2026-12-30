//! Active turn execution state, turn-item preview projection, ANSI terminal normalization,
//! and credential-redacted failure construction.

mod delta;
pub(crate) mod failure;
pub(crate) mod live;
mod projection;
pub(crate) mod subagent;
pub(crate) mod terminal;

#[cfg(test)]
mod tests;

pub(crate) use self::failure::MAX_FAILURE_SUMMARY_BYTES;
pub use self::live::StreamingConfig;
pub(crate) use self::projection::{
    extract_item_detail, hydrate_turn_items, project_item_for_snapshot,
    project_item_for_snapshot_in_place,
};
pub use self::terminal::truncate_utf8_head as truncate_utf8_head_str;
