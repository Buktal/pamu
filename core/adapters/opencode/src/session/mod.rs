//! Active OpenCode 2.x session facade exposing `Session`, `open`, `SseReconnectPolicy`,
//! turn dispatch, and remote external MCP synchronization.

pub(crate) mod dispatch;
mod handlers;
pub(crate) mod mcp;
mod open;
pub(crate) mod reconnect;
mod runner;
mod state;

pub(crate) use self::runner::run_connection;
