//! Shared DTOs and bounds for custom thread tags.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Maximum Unicode scalar character count allowed for a single custom thread tag.
pub const MAX_THREAD_TAG_CHARS: usize = 32;

/// Maximum distinct custom tags persisted on a single thread.
pub const MAX_TAGS_PER_THREAD: usize = 16;

/// Request payload adding and/or removing custom tags across one or more threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateThreadsTagsInput {
    pub thread_ids: Vec<Uuid>,
    #[serde(default)]
    pub add_tags: Vec<String>,
    #[serde(default)]
    pub remove_tags: Vec<String>,
}
