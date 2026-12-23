//! Cross-platform OS and host primitives shared by the runtime, provider adapters, and desktop
//! shell with zero upward workspace dependencies: supervised subprocess trees (`process`),
//! desktop host FFI (`host`), shared outbound HTTP/proxy client pooling (`http`), atomic
//! filesystem I/O and transient lock retry (`fs_atomic`), and canonical/directory path resolution
//! (`paths`).

pub mod fs_atomic;
pub mod host;
pub mod http;
pub mod paths;
pub mod process;
mod process_tree;

#[cfg(test)]
mod tests;
