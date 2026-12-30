//! Runtime-owned persistent follow-up queue coordination, edit-pause registry,
//! server-side auto-dequeue, and IPC command handlers.

mod commands;
mod dispatch;
mod registry;

pub(in crate::runtime) use self::dispatch::{
    pause_followups_if_non_empty, promote_queued_followup,
};
pub(in crate::runtime) use self::registry::FollowupRuntimeRegistry;
