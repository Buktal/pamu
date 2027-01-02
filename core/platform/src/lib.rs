//! Cross-platform OS and host primitives shared by the runtime, provider adapters, and desktop
//! shell with zero upward workspace dependencies: startup diagnostic stage constants
//! (`diagnostics`), supervised subprocess trees (`process`), desktop host FFI (`host`), shared
//! outbound HTTP/proxy client pooling (`http`), atomic filesystem I/O and transient lock retry
//! (`fs_atomic`), and canonical/directory path resolution (`paths`).

#[cfg(feature = "runtime-primitives")]
pub mod cli_discovery;
#[cfg(feature = "runtime-primitives")]
pub mod cli_path;
#[cfg(feature = "runtime-primitives")]
mod command_resolve;
pub mod diagnostics;
#[cfg(feature = "runtime-primitives")]
pub use command_resolve::{resolve_command_for_spawn, tokenize_cli_args};
#[cfg(feature = "runtime-primitives")]
pub mod fs_atomic;
#[cfg(feature = "runtime-primitives")]
pub mod host;
#[cfg(feature = "runtime-primitives")]
pub mod http;
#[cfg(feature = "runtime-primitives")]
mod http_proxy;
#[cfg(feature = "runtime-primitives")]
pub mod local_ipc;
#[cfg(feature = "runtime-primitives")]
pub mod login_shell_env;
#[cfg(feature = "runtime-primitives")]
pub mod paths;
#[cfg(feature = "runtime-primitives")]
pub mod process;
#[cfg(feature = "runtime-primitives")]
mod process_io;
#[cfg(feature = "runtime-primitives")]
mod process_tree;

#[cfg(test)]
mod tests;
