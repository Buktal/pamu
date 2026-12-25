//! Live Pi RPC session facade coordinating startup initialization, hot model/thinking
//! switching, and the active turn/event multiplexing loop.

mod init;
mod runner;
mod state;

pub(crate) use self::runner::run;
