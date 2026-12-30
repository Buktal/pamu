//! Managed two-phase turn attachment store (`attachments/staged/` and `attachments/<thread_id>/`).
//! Enforces count (32), total size (50 MiB), per-scope staging concurrency (2) with bounded tracked scopes (64),
//! cancellation cleanup, single transient I/O retry, atomic claim/rollback, lightweight previews,
//! and startup/periodic expiration sweeps (1h `.part` / 24h unclaimed staged files).

mod claim;
pub(crate) mod encoding;
mod manager;
mod service;
mod staging;
mod types;

#[cfg(test)]
mod tests;

pub(crate) use self::claim::ClaimedBatch;
pub(crate) use self::manager::{AttachmentManager, PERIODIC_SWEEP_INTERVAL};
pub use self::manager::{
    MAX_INLINE_EXPAND_TEXT_BYTES, MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_TRACKED_STAGING_SCOPES,
    MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
    STAGED_FILE_TTL, STAGED_PART_TTL,
};
pub(in crate::attachments) use self::manager::{
    MAX_INLINE_THUMBNAIL_BYTES, META_SUFFIX, remove_if_exists,
};
pub use self::service::{AttachmentGateFuture, AttachmentService, AttachmentWriteGate};
pub use self::types::{AttachmentSweepReport, StageAttachmentInput, StagedAttachment};
