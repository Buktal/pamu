//! Shared adapter support helpers: session sharing (`session`), turn state machine skeleton
//! (`turn`), bounded NDJSON stdio transport (`stdio`), workspace containment (`path`),
//! client-side permission gating (`policy`), bounded subagent tracking (`subagents`),
//! model catalog merging (`models`), structured provider failure and CLI probe classification
//! (`failure`), reasoning effort normalization (`reasoning`), attachment encoding (`attachments`),
//! auth-file scanning (`auth`), and tool payload presentation (`tools`).

#![forbid(unsafe_code)]

pub mod attachments;
pub mod auth;
pub mod failure;
pub mod models;
pub mod path;
pub mod policy;
pub mod reasoning;
pub mod session;
pub mod sessions;
pub mod stdio;
pub mod subagents;
pub mod tools;
pub mod turn;

#[cfg(test)]
mod tests;
