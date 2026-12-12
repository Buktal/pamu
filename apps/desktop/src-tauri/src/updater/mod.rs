//! Narrow facade for the desktop auto-updater subsystem.

mod service;
#[cfg(test)]
mod tests;

pub(crate) use self::service::{UpdateManager, detect_packaging};
