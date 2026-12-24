//! Dependency-free diagnostic stage identifiers shared by the runtime, desktop host, and
//! automation tooling (`xtask`) so compile-time stage checks never require `pamu-agent-runtime`.

/// Stage names for diagnostic records; the single source shared by the runtime, hosts, and tooling.
pub mod stage {
    pub const HOST: &str = "host";
    pub const STARTUP: &str = "startup";
    pub const STORAGE: &str = "storage";
    pub const WINDOW: &str = "window";
    pub const UI: &str = "ui";
    pub const READY: &str = "ready";
    pub const ACTIVATION: &str = "activation";
    pub const EXIT: &str = "exit";
    pub const LOGGING: &str = "logging";
    pub const RUNTIME: &str = "runtime";
    pub const PROVIDER: &str = "provider";
    pub const DIAGNOSTICS: &str = "diagnostics";
    pub const UPDATER: &str = "updater";
}
