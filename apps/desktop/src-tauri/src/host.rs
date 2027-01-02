//! Single two-phase Tauri-managed host container (`DesktopHost`) replacing scattered state slots
//! with a synchronous startup/lifecycle surface and a single `OnceLock<OpenedHostServices>` bundle.

use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};

use pamu_agent_runtime::{
    AgentRuntime, AttachmentService, CheckpointService, CommandFailureCode, GitService,
    ManagedWorktreeService, PullRequestService, ScheduledTaskService, TerminalManager,
    TextGenerationService, WorkspaceFilesService, diagnostics::stage,
};

use crate::{
    browser_preview::BrowserPreviewManager,
    commands::{HostCommandError, HostResult, worktrees::WorktreeProbeCoordinator},
    host_store::{secrets::InstanceSecretStore, settings::SettingsStore},
    lifecycle::{
        auto_archive::AutoArchiveScheduler,
        exit::ExitCoordinator,
        local_logs::LocalLogs,
        run_marker::RunMarker,
        startup::Startup,
        subscriptions::{TerminalSubscriptions, ThreadSubscriptions},
        tray::TrayState,
    },
    mcp_host::{DegradedLocalPipeServer, LocalMcpHost},
    providers::{
        antigravity_auth::AntigravityAuthManager, codex_auth_watcher::CodexAuthWatcher,
        instances::DesktopInstanceResolver, marketplace::MarketplaceManager,
    },
    updater::UpdateManager,
};

/// All storage-, runtime-, and stream-backed host services opened once on the startup worker thread.
pub struct OpenedHostServices {
    pub settings: Arc<SettingsStore>,
    pub secrets: Arc<InstanceSecretStore>,
    pub resolver: Arc<DesktopInstanceResolver>,
    pub runtime: AgentRuntime,
    pub terminals: TerminalManager,
    pub git: GitService,
    pub pull_requests: PullRequestService,
    pub text_generation: TextGenerationService,
    pub workspace_files: WorkspaceFilesService,
    pub attachments: AttachmentService,
    pub worktrees: ManagedWorktreeService,
    pub checkpoints: CheckpointService,
    pub scheduled_tasks: ScheduledTaskService,
    pub thread_subscriptions: ThreadSubscriptions,
    pub terminal_subscriptions: TerminalSubscriptions,
    pub worktree_probes: WorktreeProbeCoordinator,
    pub codex_auth_watcher: CodexAuthWatcher,
    pub auto_archive: AutoArchiveScheduler,
    pub mcp_host: Arc<LocalMcpHost>,
    pub run_marker: Option<RunMarker>,
}

/// Single Tauri-managed container owning both synchronous startup coordinators and the asynchronously
/// opened `OpenedHostServices` bundle (`OnceLock`).
#[derive(Default)]
pub struct DesktopHost {
    pub startup: Startup,
    pub exit: ExitCoordinator,
    pub tray: TrayState,
    pub antigravity_auth: AntigravityAuthManager,
    pub browser_preview: BrowserPreviewManager,
    pub marketplace: MarketplaceManager,
    degraded_mcp_pipe: Mutex<Option<DegradedLocalPipeServer>>,
    shortcut_recording: AtomicBool,
    local_logs: OnceLock<LocalLogs>,
    updater: OnceLock<UpdateManager>,
    services: OnceLock<OpenedHostServices>,
}

impl DesktopHost {
    /// Records the initialized local diagnostic log descriptor once during host setup.
    pub fn set_local_logs(&self, logs: LocalLogs) {
        let _ = self.local_logs.set(logs);
    }

    /// Returns the initialized local diagnostic log descriptor, if setup has completed.
    pub fn local_logs(&self) -> Option<&LocalLogs> {
        self.local_logs.get()
    }

    /// Returns the initialized local diagnostic log descriptor or a controlled host error.
    pub fn require_local_logs(&self) -> HostResult<&LocalLogs> {
        self.local_logs.get().ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::LOGGING,
                "本地日志服务尚未初始化",
            )
        })
    }

    /// Records the desktop `UpdateManager` once during host setup.
    pub fn set_updater(&self, updater: UpdateManager) {
        let _ = self.updater.set(updater);
    }

    /// Returns the desktop `UpdateManager`, if setup has completed.
    pub fn updater(&self) -> Option<&UpdateManager> {
        self.updater.get()
    }

    /// Installs the opened storage, runtime, and subscription services atomically once.
    /// Returns `true` if installed, or `false` if services were already initialized.
    pub fn install_services(&self, services: OpenedHostServices) -> bool {
        self.services.set(services).is_ok()
    }

    /// Returns the opened services bundle if asynchronous storage initialization has completed.
    pub fn services(&self) -> Option<&OpenedHostServices> {
        self.services.get()
    }

    /// Returns the opened services bundle or a controlled host error if startup has not finished.
    pub fn require_services(&self) -> HostResult<&OpenedHostServices> {
        self.services.get().ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::STARTUP,
                "桌面宿主服务尚未就绪",
            )
        })
    }

    /// Registers a degraded local IPC error responder started when headless storage open fails.
    pub fn set_degraded_mcp_pipe(&self, server: DegradedLocalPipeServer) {
        *self.degraded_mcp_pipe.lock().expect("lock poisoned") = Some(server);
    }

    /// Takes any active degraded local IPC responder so shutdown can drain and unlink it cleanly.
    pub fn take_degraded_mcp_pipe(&self) -> Option<DegradedLocalPipeServer> {
        self.degraded_mcp_pipe.lock().expect("lock poisoned").take()
    }

    /// Updates whether the frontend is actively recording a shortcut override (pausing macOS menu accelerators).
    pub fn set_shortcut_recording(&self, recording: bool) {
        self.shortcut_recording.store(recording, Ordering::Release);
    }

    /// Reports whether the frontend is actively recording a shortcut override.
    pub fn is_shortcut_recording(&self) -> bool {
        self.shortcut_recording.load(Ordering::Acquire)
    }
}
