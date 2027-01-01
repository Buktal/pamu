//! Shared adapter support helpers: session sharing (`session`), turn state machine skeleton
//! (`turn`), bounded NDJSON stdio transport (`stdio`), client-side permission gating and
//! workspace containment (`policy`), bounded subagent tracking (`subagents`), model catalog
//! merging (`models`), structured provider failure and CLI probe classification (`failure`),
//! reasoning effort normalization (`reasoning`), attachment encoding (`attachments`), auth-file
//! scanning (`auth`), skill invocation formatting (`skills`), and tool payload presentation (`tools`).

pub mod attachments;
pub mod auth;
pub mod elicitation;
pub mod failure;
pub mod models;
pub mod policy;
pub mod reasoning;
pub mod session;
pub mod sessions;
pub mod skills;
pub mod stdio;
pub mod subagents;
pub mod text_gen;
pub mod tools;
pub mod turn;

#[cfg(test)]
mod tests;
