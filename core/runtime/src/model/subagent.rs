//! Bounded read-only subagent trace entry DTO and single-source capacity upper bounds
//! embedded in `TurnItem::SubagentSummary` and exported to `@pamu/contracts`.

use pamu_provider_api::{SubagentItemKind, ToolCallStatus, ToolKind};
use serde::{Deserialize, Serialize};

/// Maximum number of bounded read-only trace entries retained per `TurnItem::SubagentSummary`.
pub const MAX_SUBAGENT_TRACE_ITEMS: usize = 128;

/// Maximum UTF-8 byte length for any single string field inside one `SubagentTraceEntry`.
pub const MAX_SUBAGENT_TRACE_ITEM_BYTES: usize = 64 * 1024;

/// Maximum aggregate UTF-8 byte budget across all `trace_items` inside one `TurnItem::SubagentSummary`.
pub const MAX_SUBAGENT_TRACE_TOTAL_BYTES: usize = 256 * 1024;

/// Maximum concurrent read-only subagent detail tabs open in the desktop workspace side pane.
pub const MAX_OPEN_SUBAGENT_TABS: usize = 8;

/// Maximum active and settled subagent entries retained inside the bottom-dock status capsule popover.
pub const MAX_CAPSULE_SUBAGENT_ENTRIES: usize = 32;

/// One bounded read-only execution trace entry captured from a native subagent's detail stream.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTraceEntry {
    pub item_id: String,
    pub kind: SubagentItemKind,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub tool_kind: Option<ToolKind>,
    #[serde(default)]
    pub status: Option<ToolCallStatus>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub input_preview: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub completed: bool,
}

impl SubagentTraceEntry {
    /// Returns the total UTF-8 byte weight of this trace entry's string payload fields.
    pub fn payload_bytes(&self) -> usize {
        self.item_id.len()
            + self.title.as_ref().map_or(0, String::len)
            + self.tool_name.as_ref().map_or(0, String::len)
            + self.text.as_ref().map_or(0, String::len)
            + self.input_preview.as_ref().map_or(0, String::len)
            + self.output.as_ref().map_or(0, String::len)
            + self.error.as_ref().map_or(0, String::len)
    }
}
