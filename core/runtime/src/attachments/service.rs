//! Sibling `AttachmentService` handle owning async two-phase attachment staging, cancellation,
//! preview reads, and expiration sweeps without routing through `AgentRuntime`.

use std::{future::Future, path::Path, pin::Pin, sync::Arc, time::Duration};

use uuid::Uuid;

use crate::RuntimeError;

use super::{
    AttachmentManager, STAGED_FILE_TTL, STAGED_PART_TTL,
    types::{AttachmentSweepReport, StageAttachmentInput, StagedAttachment},
};

/// Boxed future returned by `AttachmentWriteGate::check_writable`.
pub type AttachmentGateFuture<'a> =
    Pin<Box<dyn Future<Output = Result<(), RuntimeError>> + Send + 'a>>;

/// Optional pre-staging admission check enforcing the runtime shutdown barrier.
pub trait AttachmentWriteGate: Send + Sync {
    /// Verifies that new attachments may be staged right now.
    fn check_writable(&self) -> AttachmentGateFuture<'_>;
}

/// Host-independent sibling service handle for composer attachment staging, cancellation, previews, and sweeps.
#[derive(Clone)]
pub struct AttachmentService {
    manager: AttachmentManager,
    write_gate: Option<Arc<dyn AttachmentWriteGate>>,
}

impl AttachmentService {
    /// Opens a standalone `AttachmentService` rooted alongside `database_path` with no write gate.
    pub fn for_database(database_path: &Path) -> Self {
        Self {
            manager: AttachmentManager::for_database(database_path),
            write_gate: None,
        }
    }

    /// Creates an `AttachmentService` sharing an `AttachmentManager` and write gate with `AgentRuntime`.
    pub(crate) fn from_manager(
        manager: AttachmentManager,
        write_gate: Arc<dyn AttachmentWriteGate>,
    ) -> Self {
        Self {
            manager,
            write_gate: Some(write_gate),
        }
    }

    /// Phase 1: stages one attachment (local file, inline bytes, or oversized text) into `attachments/staged/`.
    /// Enforces the configured shutdown write gate, 50 MiB limit, and per-scope concurrency of 2.
    pub async fn stage(
        &self,
        scope_key: String,
        staging_id: Option<String>,
        input: StageAttachmentInput,
    ) -> Result<StagedAttachment, RuntimeError> {
        if let Some(gate) = &self.write_gate {
            gate.check_writable().await?;
        }
        self.manager.stage(scope_key, staging_id, input).await
    }

    /// Cancels an in-flight staging job or deletes an already-staged pending attachment and its sidecar.
    pub async fn cancel_staged(&self, attachment_id: &str) -> Result<(), RuntimeError> {
        let manager = self.manager.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || manager.cancel_staged(&id))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "Failed to cancel staged attachment task".into(),
                ))
            })?
    }

    /// Reads an image attachment preview as a `data:<mime>;base64,...` URL from claimed or staged storage.
    pub async fn read_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        let manager = self.manager.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || manager.read_preview(thread_id, &id))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "Failed to read attachment preview".into(),
                ))
            })?
    }

    /// Sweeps expired staging fragments (>1h `.part`) and unclaimed staged files (>24h).
    pub async fn sweep_expired(&self) -> Result<AttachmentSweepReport, RuntimeError> {
        self.sweep_expired_with_ttl(STAGED_PART_TTL, STAGED_FILE_TTL)
            .await
    }

    /// Sweeps expired staging fragments and unclaimed staged files using explicit TTL thresholds.
    pub async fn sweep_expired_with_ttl(
        &self,
        part_ttl: Duration,
        staged_ttl: Duration,
    ) -> Result<AttachmentSweepReport, RuntimeError> {
        let manager = self.manager.clone();
        tokio::task::spawn_blocking(move || manager.sweep_expired(part_ttl, staged_ttl))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "Failed to clean up expired staged attachments".into(),
                ))
            })?
    }
}
