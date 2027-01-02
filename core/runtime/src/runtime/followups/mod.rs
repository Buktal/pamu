//! Runtime-owned persistent follow-up queue coordination, edit-pause registry,
//! server-side auto-dequeue, and IPC command handlers.

mod commands;
mod dispatch;
mod registry;

pub(in crate::runtime) use self::commands::{MAX_FOLLOWUP_PROMPT_BYTES, MAX_FOLLOWUP_REFERENCES};
pub(in crate::runtime) use self::dispatch::{
    finish_enqueued_followup_pause, promote_queued_followup,
};
pub(in crate::runtime) use self::registry::FollowupRuntimeRegistry;
