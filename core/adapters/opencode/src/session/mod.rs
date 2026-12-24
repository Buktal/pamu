//! Active OpenCode 2.x session facade exposing `Session`, `open`, `SseReconnectPolicy`,
//! turn dispatch, and remote external MCP synchronization.

pub(crate) mod dispatch;
mod handlers;
pub(crate) mod mcp;
mod open;
pub(crate) mod reconnect;
mod runner;

pub(crate) use self::open::open;
pub(crate) use self::runner::Session;
