//! DTOs for full-text search across active (non-archived) threads owned by the storage search engine.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::model::CONTRACTS_FILE;

/// Request payload for full-text search across active threads (with optional archived inclusion).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchQuery {
    pub query: String,
    pub workspace_id: Option<Uuid>,
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_archived: bool,
}

/// Identifies which indexed source matched a thread search hit.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadSearchMatchKind {
    Title,
    User,
    Assistant,
}

/// Reports which execution strategy served a thread search query.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadSearchMode {
    Empty,
    FtsTrigram,
    ShortScan,
}

/// One title or message hit returned by workspace/global thread full-text search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchHit {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub workspace_name: Option<String>,
    pub workspace_path: String,
    pub thread_title: Option<String>,
    pub turn_id: Option<Uuid>,
    pub kind: ThreadSearchMatchKind,
    pub snippet: String,
    #[ts(type = "number")]
    pub matched_at: i64,
    #[ts(type = "number")]
    pub thread_updated_at: i64,
}

/// Bounded response returned by `AgentRuntime::search_threads`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchResponse {
    pub query: String,
    pub mode: ThreadSearchMode,
    pub hits: Vec<ThreadSearchHit>,
    pub truncated: bool,
    pub degraded_short_query: bool,
}
