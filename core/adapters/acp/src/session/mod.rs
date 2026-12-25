//! Active ACP v1 session facade combining connection initialization, prompt/compaction dispatch,
//! bounded permission/elicitation interaction responders, and inbound update routing.

pub(crate) mod interactions;
mod prompt;
pub(crate) mod responder;
pub(crate) mod runner;
mod state;

pub(crate) use self::runner::{conversation, decode_session_update_only};
pub(crate) use self::state::{AcpConversation, Active, Peer};
