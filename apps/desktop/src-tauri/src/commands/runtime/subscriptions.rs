//! Active thread IPC stream subscription registry and shared subscription error builders.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult};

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
    /// Registers a subscription cancel sender, rejecting duplicate IDs before enforcing the capacity bound.
    pub(crate) fn try_register<F>(
        &self,
        subscription_id: Uuid,
        cancel: oneshot::Sender<()>,
        on_before_insert: F,
    ) -> HostResult<()>
    where
        F: FnOnce() -> HostResult<()>,
    {
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
        if cancellations.contains_key(&subscription_id) {
            return Err(subscription_conflict());
        }
        if cancellations.len() >= MAX_IPC_SUBSCRIPTIONS {
            return Err(subscription_limit_reached("会话订阅数量已达上限"));
        }
        on_before_insert()?;
        cancellations.insert(subscription_id, cancel);
        Ok(())
    }

    /// Cancels one active thread stream subscription by `subscription_id`.
    pub(crate) fn cancel(&self, subscription_id: Uuid) -> HostResult<()> {
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
        if let Some(cancel) = cancellations.remove(&subscription_id) {
            let _ = cancel.send(());
        }
        Ok(())
    }

    /// Cancels all active thread stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            for (_, cancel) in cancellations.drain() {
                let _ = cancel.send(());
            }
        }
    }
}
