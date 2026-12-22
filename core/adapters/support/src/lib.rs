//! Shared adapter support helpers: session sharing (`session`), turn state machine skeleton
//! (`turn`), bounded NDJSON stdio transport (`stdio`), workspace containment (`path`),
//! structured provider failure and CLI probe classification (`failure`), reasoning effort
//! normalization (`reasoning`), attachment encoding (`attachments`), auth-file scanning (`auth`),
//! and tool payload presentation (`tools`).

pub mod attachments;
pub mod auth;
pub mod failure;
pub mod path;
pub mod reasoning;
pub mod session;
pub mod sessions;
pub mod stdio;
pub mod tools;
pub mod turn;

#[cfg(test)]
mod tests;
