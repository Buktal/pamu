//! Narrow facade exporting bounded SQLite composer draft storage capacity constants.

mod store;

pub use store::{COMPOSER_DRAFT_MAX_BYTES, MAX_COMPOSER_DRAFTS};
