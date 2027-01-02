//! Host-independent desktop IPC contract definitions shared by `apps/desktop/src-tauri`
//! and generated directly into `@pamu/contracts` (`packages/contracts/bindings.ts` and `constants.ts`).
//! Keeps desktop host DTOs and event channel names decoupled from Tauri compilation so contract
//! generation and CI verification stay fast without native WebView dependencies.

pub mod antigravity;
pub mod browser;
pub mod data_recovery;
pub mod deep_link;
pub mod errors;
pub mod local_mcp;
pub mod marketplace;
pub mod settings;
pub mod shell;
pub mod typography;
pub mod updater;

#[cfg(test)]
mod tests;

pub use antigravity::{AntigravityAuthEventPayload, AntigravityLoginStartResult};
pub use browser::{
    BROWSER_PREVIEW_EVENT, BrowserMoreMenuAction, BrowserMoreMenuItem, BrowserPreviewEventPayload,
    BrowserViewportBounds, MAX_BROWSER_LOCAL_ASSET_BYTES, MAX_BROWSER_URL_CHARS,
    MAX_OPEN_BROWSER_TABS, MAX_WEB_ELEMENT_HTML_CHARS, MAX_WEB_ELEMENT_TEXT_CHARS,
    PickedWebElement, PickedWebElementRect, PickedWebElementStyle,
};
pub use data_recovery::{
    CredentialsVaultResetResult, DataExportResult, DatabaseRestoreRequest, DatabaseRestoreResult,
    LocalStorageInfo, SettingsExportResult, SettingsImportMode, SettingsImportPreview,
    SettingsImportPreviewRequest, SettingsImportRequest, SettingsImportResult,
};
pub use deep_link::{
    ACTIVE_DEEP_LINK_SCHEME, DEEP_LINK_DEV_SCHEME, DEEP_LINK_PREVIEW_MAX_CHARS,
    DEEP_LINK_PREVIEW_MAX_LINES, DEEP_LINK_RECEIVED_EVENT, DEEP_LINK_RELEASE_SCHEME,
    DeepLinkParseError, DeepLinkRoute, DeepLinkWorkspaceTarget, MAX_DEEP_LINK_PROMPT_BYTES,
    MAX_DEEP_LINK_RAW_URL_BYTES, MAX_PENDING_DEEP_LINKS, PendingDeepLinkEvent,
    build_deep_link_prompt_preview, contains_unicode_bidi_char, deep_link_scheme_for_build,
    format_thread_deep_link, is_deep_link_network_path, is_pre_stat_network_path,
    is_unicode_bidi_char, parse_deep_link_url, redact_deep_link_for_log, strip_unicode_bidi_chars,
    validate_deep_link_local_path_pre_stat,
};
pub use errors::{CommandFailureCode, CommandFailureEnvelope, MAX_IPC_ERROR_DETAIL_BYTES};
pub use local_mcp::{
    LocalMcpClientConfigFormat, LocalMcpClientConfigPreview, LocalMcpClientConfigWriteResult,
    LocalMcpClientTarget, LocalMcpSettingsPatch, LocalMcpStateSnapshot, LocalMcpTokenReadResult,
};
pub use marketplace::{
    ACP_REGISTRY_FETCH_TIMEOUT_MS, ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_MAX_AGENTS,
    ACP_REGISTRY_MAX_BYTES, ACP_REGISTRY_URL, AcpAuthenticateResult, AcpRegistryBinaryDist,
    AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryPackageDist, AcpTerminalAuthCommand,
    BuiltinProvider, CliCommandGuidance, CliGuidanceAction, CliGuidanceChannelKind,
    CliGuidanceTemplateKind, MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
    MARKETPLACE_PROBE_MAX_CONCURRENCY, MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
    MarketplaceAgentEntry, MarketplaceCatalogSnapshot, MarketplaceOrigin, MarketplaceVersionState,
};
pub use settings::{
    AUTO_ARCHIVE_ALLOWED_DAYS, AUTO_ARCHIVE_MAX_BATCH_THREADS, AUTO_ARCHIVE_SCAN_INTERVAL_MS,
    AUTO_ARCHIVE_STARTUP_DELAY_MS, CURRENT_SETTINGS_VERSION, CommandRuleEffect, ComposerSendKey,
    DEFAULT_AUTO_ARCHIVE_AFTER_DAYS, DEFAULT_UI_ZOOM_PERCENT, DesktopSettings,
    DesktopSettingsPatch, LOCAL_MCP_MAX_HTTP_PORT, LOCAL_MCP_MIN_HTTP_PORT,
    LOGIN_SHELL_ENV_TIMEOUT_MS, LanguagePreference, LocalMcpHttpBindMode, LocalMcpSettings,
    MAX_COMMAND_RULE_PATTERN_CHARS, MAX_COMMAND_RULES_PER_WORKSPACE, MAX_CUSTOM_CA_CERT_BYTES,
    MAX_CUSTOM_CA_CERT_PATH_CHARS, MAX_DISABLED_USER_SKILLS, MAX_EXTERNAL_EDITOR_CHARS,
    MAX_LOCAL_MCP_HTTP_SESSIONS, MAX_UI_ZOOM_PERCENT, MAX_WORKSPACE_COMMAND_RULE_SCOPES,
    MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, MAX_WORKSPACE_RULE_KEY_CHARS, MIN_UI_ZOOM_PERCENT,
    ManagedWorktreeRootsInfo, OutboundProxyMode, OutboundProxySettings, OutboundProxySettingsPatch,
    ProviderDefaultsPatch, ShortcutBindingOverride, ThemePreference, WindowState,
    WorkspaceCommandRule, WorkspaceCommandRuleAction, WorkspaceCommandRulesPatch,
    WorkspaceReasoningEffortPatch,
};
pub use shell::{
    CliPathInstallState, CliPathStatus, ExitPromptDismissedPayload, ExitPromptPayload, HostInfo,
    HostPlatform, HostWakeEvent, MenuAction, NotificationClickedEvent, OpenInExternalEditorRequest,
    ProviderAuthChangedEvent, ScheduledTasksChangedEvent, SettingsRecoveryKind,
    SettingsRecoveryNotice, StartupRecoveryState, StartupVaultError, ThreadActivityEvent,
    ThreadActivityStatus, ThreadsAutoArchivedEvent, UiFailure, UncleanExitInfo,
    WorkspaceLaunchRequestedEvent,
};
pub use typography::{
    DEFAULT_CODE_FONT_SIZE, DEFAULT_CODE_FONT_STACK, DEFAULT_TERMINAL_FONT_SIZE,
    DEFAULT_UI_FONT_SIZE, DEFAULT_UI_FONT_STACK, MAX_CODE_FONT_SIZE, MAX_FONT_FAMILY_CHARS,
    MAX_TERMINAL_FONT_SIZE, MAX_UI_FONT_SIZE, MIN_CODE_FONT_SIZE, MIN_TERMINAL_FONT_SIZE,
    MIN_UI_FONT_SIZE, format_css_font_stack, is_valid_font_family,
    normalize_and_validate_font_family,
};
pub use updater::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS, DEFAULT_RELEASES_PAGE_URL,
    DEFAULT_UPDATE_ENDPOINT, DesktopUpdateDownloadProgress, DesktopUpdateErrorContext,
    DesktopUpdateInstallOutcome, DesktopUpdatePackagingKind, DesktopUpdateState,
    DesktopUpdateStatus, UPDATER_STATE_EVENT, UpdaterMessageCode,
};

/// Tauri event channel pushing Antigravity in-app OAuth login progress and validated URLs.
pub const ANTIGRAVITY_AUTH_EVENT: &str = "pamu://antigravity-auth-event";

/// Tauri event channel prompting the main window when active turns or pending approvals require exit confirmation.
pub const EXIT_PROMPT_EVENT: &str = "pamu://exit-requested";

/// Tauri event channel dismissing a stale or superseded WebView exit confirmation prompt.
pub const EXIT_PROMPT_DISMISSED_EVENT: &str = "pamu://exit-prompt-dismissed";

/// Tauri event channel switching the exit confirmation dialog into non-dismissible settling mode.
pub const EXIT_SETTLING_EVENT: &str = "pamu://exit-settling";

/// Tauri event channel emitted when watched Git metadata directories detect a debounced change.
pub const GIT_CHANGED_EVENT: &str = "pamu://git-changed";

/// Tauri event channel emitted when the desktop host detects an OS sleep/wake wall-clock jump.
pub const HOST_WAKE_EVENT: &str = "pamu://host-wake";

/// Tauri event channel forwarding OS notification clicks targeting a specific thread.
pub const NOTIFICATION_CLICKED_EVENT: &str = "pamu://notification-clicked";

/// Tauri event channel forwarding native macOS menu bar actions to the main window.
pub const MENU_ACTION_EVENT: &str = "pamu://menu-action";

/// Tauri event channel emitted when an external provider credential file (e.g. Codex `auth.json`) changes.
pub const PROVIDER_AUTH_CHANGED_EVENT: &str = "pamu://provider-auth-changed";

/// Tauri event channel carrying throttled passive or manually refreshed provider quota windows.
pub const RUNTIME_QUOTA_UPDATED_EVENT: &str = "pamu://runtime-quota-updated";

/// Tauri event channel broadcasting lightweight non-sensitive thread activity transitions across workspaces.
pub const RUNTIME_THREAD_ACTIVITY_EVENT: &str = "pamu://runtime-thread-activity";

/// Tauri event channel emitted whenever local scheduled tasks or their run ledger change.
pub const SCHEDULED_TASKS_CHANGED_EVENT: &str = "pamu://scheduled-tasks-changed";

/// Tauri event channel emitted when background auto-archive moves idle threads into the archive.
pub const THREADS_AUTO_ARCHIVED_EVENT: &str = "pamu://threads-auto-archived";

/// Tauri event channel emitted when watched expanded workspace directories change on disk.
pub const WORKSPACE_DIRS_CHANGED_EVENT: &str = "pamu://workspace-dirs-changed";

/// Tauri event channel delivering validated terminal `pamu .` / `<dir>` workspace launches.
pub const WORKSPACE_LAUNCH_REQUESTED_EVENT: &str = "pamu://workspace-launch-requested";

/// Tauri event channel carrying managed worktree creation progress and terminal outcomes.
pub const WORKTREE_CREATION_PROGRESS_EVENT: &str = "pamu://worktree-creation-progress";

pub(crate) use pamu_provider_api::util::double_option;
