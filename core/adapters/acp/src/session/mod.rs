//! Active ACP v1 session facade combining connection initialization, prompt/compaction dispatch,
//! bounded permission/elicitation interaction responders, and inbound update routing.

pub(crate) mod interactions;
mod prompt;
pub(crate) mod runner;

pub(crate) use self::runner::{
    AcpConversation, Active, Peer, conversation, decode_session_update_only,
};
