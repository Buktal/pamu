//! Native session operation command and query handlers on `AgentRuntime`.
//! Read queries inspect SQLite state directly; action handlers dispatch compaction, forking,
//! external native session import, subagent cancellation, and same-thread provider switching.

use uuid::Uuid;

use crate::{
    RuntimeError,
    session_ops::{
        CancelSubagentRequest, CommitProviderSwitchRequest, CommitProviderSwitchResult,
        CompactThreadRequest, CompactThreadResult, ForkThreadRequest, ForkThreadResult,
        ImportNativeSessionsRequest, ImportNativeSessionsResult, ListNativeSessionsRequest,
        ListNativeSessionsResult, ListThreadSubagentsResult, ProviderSwitchPreview,
        ProviderSwitchPreviewRequest, ThreadContextHandoffRecord, ThreadSessionBinding,
        ThreadSubagentDetail,
    },
};

use super::super::AgentRuntime;

impl AgentRuntime {
    /// Lists all native subagent summaries for a thread alongside its exact total count.
    pub async fn list_thread_subagents(
        &self,
        thread_id: Uuid,
    ) -> Result<ListThreadSubagentsResult, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.list_thread_subagents(thread_id)
    }

    /// Loads one native subagent summary plus its retained read-only trace items.
    pub async fn get_thread_subagent_detail(
        &self,
        thread_id: Uuid,
        subagent_id: Uuid,
    ) -> Result<ThreadSubagentDetail, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state
            .store
            .get_thread_subagent_detail(thread_id, subagent_id)
    }

    /// Lists all active and historical native session bindings for a thread, active first.
    pub async fn list_thread_session_bindings(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadSessionBinding>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.list_thread_session_bindings(thread_id)
    }

    /// Lists all persisted cross-provider context handoff audit records for a thread, newest first.
    pub async fn list_thread_context_handoffs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadContextHandoffRecord>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.list_thread_context_handoffs(thread_id)
    }

    /// Loads one persisted cross-provider context handoff record including its verbatim carried text.
    pub async fn get_thread_context_handoff(
        &self,
        thread_id: Uuid,
        handoff_id: Uuid,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state
            .store
            .get_thread_context_handoff(thread_id, handoff_id)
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

    /// Lists external native sessions discovered for a provider instance with dual-table ownership
    /// and live external lock annotations.
    pub async fn list_native_sessions(
        &self,
        request: ListNativeSessionsRequest,
    ) -> Result<ListNativeSessionsResult, RuntimeError> {
        self.list_native_sessions_impl(request).await
    }

    /// Batch-imports selected external native sessions into Pamu threads with dual deduplication,
    /// external lock guards, permission clamping, and bounded read-only history restoration.
    pub async fn import_native_sessions(
        &self,
        request: ImportNativeSessionsRequest,
    ) -> Result<ImportNativeSessionsResult, RuntimeError> {
        self.import_native_sessions_impl(request).await
    }

    /// Requests cancellation of one active native subagent on a thread when supported by the provider.
    pub async fn cancel_thread_subagent(
        &self,
        request: CancelSubagentRequest,
    ) -> Result<(), RuntimeError> {
        self.cancel_thread_subagent_impl(request).await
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
