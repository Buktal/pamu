//! Narrow facade for the desktop auto-updater subsystem.

pub(crate) mod policy;
pub(crate) mod service;
mod state;
#[cfg(test)]
mod tests;

pub(crate) use self::policy::detect_packaging;
pub(crate) use self::service::UpdateManager;
