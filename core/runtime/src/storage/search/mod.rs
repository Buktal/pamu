//! Contentless FTS5 trigram search index synchronization, query DTOs, FTS query execution,
//! and bounded short-query fallback scanning facade.

pub(in crate::storage) mod index;
pub(crate) mod matching;
pub(crate) mod query;
mod short_scan;

pub(in crate::storage) use self::index::{
    DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn, upsert_title_index,
    upsert_turn_doc_index,
};
pub use self::matching::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS, SEARCH_SHORT_SCAN_LIMIT,
    SEARCH_SNIPPET_MAX_CHARS, SearchPolicy, ThreadSearchMatchKind, ThreadSearchMode,
    ThreadSearchQuery, ThreadSearchResponse,
};
