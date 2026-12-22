//! Narrow facade for the desktop auto-updater subsystem.

mod policy;
mod service;
mod state;
#[cfg(test)]
mod tests;

pub(crate) use self::policy::detect_packaging;
pub(crate) use self::service::UpdateManager;
