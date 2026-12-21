//! Active thread IPC stream subscription registry and shared subscription error builders.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::commands::HostCommandError;

/// Upper bound on concurrent active thread IPC stream subscriptions.
pub(crate) const MAX_IPC_SUBSCRIPTIONS: usize = 128;

/// Builds the host error reported when a stream subscription registry hits its upper bound.
pub(crate) fn subscription_limit_reached(summary: &'static str) -> HostCommandError {
    HostCommandError::host(CommandFailureCode::HostCommandFailed, stage::HOST, summary)
}

/// Builds the host error reported when a stream subscription registry lock is poisoned.
pub(crate) fn subscription_state_unavailable(summary: &'static str) -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionStateUnavailable,
        stage::HOST,
        summary,
    )
}

/// Builds the host error reported when a stream subscription ID is already registered.
pub(crate) fn subscription_conflict() -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionConflict,
        stage::HOST,
        "订阅 ID 已存在",
    )
}

/// Registry owning active thread IPC stream cancellation channels.
#[derive(Clone, Default)]
pub struct IpcSubscriptions {
    pub(super) cancellations: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
}

impl IpcSubscriptions {
    /// Cancels all active thread stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            for (_, cancel) in cancellations.drain() {
                let _ = cancel.send(());
            }
        }
    }
}
