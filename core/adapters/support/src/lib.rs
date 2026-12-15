//! Shared process supervision and adapter support: CLI discovery and OS-verified process-tree
//! reclamation (`process`), session sharing helpers (`session`), turn state machine skeleton
//! (`turn`), unified tool classification (`tools`), and structured provider failure classification
//! (`failure`).

pub mod attachments;
pub mod auth;
pub mod failure;
pub mod http;
pub mod path;
pub mod process;
mod process_tree;
pub mod reasoning;
pub mod session;
pub mod sessions;
pub mod stdio;
pub mod tools;
pub mod turn;

#[cfg(test)]
mod tests;
