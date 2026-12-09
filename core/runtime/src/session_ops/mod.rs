//! Native session operations domain contracts, explicit capacity bounds,
//! and structured error taxonomy shared across storage, runtime, IPC, and `@pamu/contracts`.

pub mod bounds;
pub mod error;
pub mod model;

pub use bounds::*;
pub use error::SessionOpsError;
pub use model::*;
