//! Native session operation command and query handlers on `AgentRuntime`.
//! Read queries inspect SQLite state directly; action handlers dispatch compaction, forking,
//! external native session import, and same-thread provider switching.

use uuid::Uuid;

use crate::{
    RuntimeError,
    session_ops::{
        CommitProviderSwitchRequest, CommitProviderSwitchResult, CompactThreadRequest,
        CompactThreadResult, ForkThreadRequest, ForkThreadResult, ImportNativeSessionsRequest,
        ImportNativeSessionsResult, ListNativeSessionsRequest, ListNativeSessionsResult,
        ProviderSwitchPreview, ProviderSwitchPreviewRequest, ThreadContextHandoffRecord,
    },
};

use crate::runtime::AgentRuntime;

impl AgentRuntime {
    /// Lists all persisted cross-provider context handoff audit records for a thread, newest first.
    pub async fn list_thread_context_handoffs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadContextHandoffRecord>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.list_thread_context_handoffs(thread_id))
            .await
    }

    /// Loads one persisted cross-provider context handoff record including its verbatim carried text.
    pub async fn get_thread_context_handoff(
        &self,
        thread_id: Uuid,
        handoff_id: Uuid,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.get_thread_context_handoff(thread_id, handoff_id))
            .await
    }

    /// Triggers manual or queued context compaction on a thread.
    pub async fn compact_thread(
        &self,
        request: CompactThreadRequest,
    ) -> Result<CompactThreadResult, RuntimeError> {
        self.compact_thread_impl(request).await
    }

    /// Cancels an active or queued context compaction on a thread.
    pub async fn cancel_thread_compaction(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        self.cancel_thread_compaction_impl(thread_id).await
    }

    /// Forks a thread at its latest state or a specific historical turn on its current execution root.
    pub async fn fork_thread(
        &self,
        request: ForkThreadRequest,
    ) -> Result<ForkThreadResult, RuntimeError> {
        self.fork_thread_impl(request).await
    }

    /// Lists external native sessions discovered for a provider instance with ownership
    /// and live external lock annotations.
    pub async fn list_native_sessions(
        &self,
        request: ListNativeSessionsRequest,
    ) -> Result<ListNativeSessionsResult, RuntimeError> {
        self.list_native_sessions_impl(request).await
    }

    /// Batch-imports selected external native sessions into Pamu threads with deduplication,
    /// external lock guards, permission clamping, and bounded read-only history restoration.
    pub async fn import_native_sessions(
        &self,
        request: ImportNativeSessionsRequest,
    ) -> Result<ImportNativeSessionsResult, RuntimeError> {
        self.import_native_sessions_impl(request).await
    }

    /// Previews routing and context handoff impact before switching a thread's provider instance.
    pub async fn preview_provider_switch(
        &self,
        request: ProviderSwitchPreviewRequest,
    ) -> Result<ProviderSwitchPreview, RuntimeError> {
        self.preview_provider_switch_impl(request).await
    }

    /// Atomically commits a pending provider instance switch on a thread.
    pub async fn commit_provider_switch(
        &self,
        request: CommitProviderSwitchRequest,
    ) -> Result<CommitProviderSwitchResult, RuntimeError> {
        self.commit_provider_switch_impl(request).await
    }
}
