//! Host-independent streaming offline diagnostic bundle generator (`<= 10 MiB` strict `.zip` cap).
//! Streams whitelisted metadata and redacted local logs directly to disk or any seekable writer,
//! trimming older logs chronologically when over budget and recording truncation in `manifest.json`.

mod builder;
mod logs;
pub mod model;
mod redaction;

#[cfg(test)]
mod tests;

pub use self::builder::{DiagnosticBundleBuilder, format_suggested_file_name};
pub use self::model::{
    DIAGNOSTIC_BUNDLE_EXCLUDED_STORES, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_SCHEMA_VERSION, DiagnosticBundleError, DiagnosticBundleExportResult,
    DiagnosticBundleInput, DiagnosticBundleManifest, DiagnosticBundleRedactionSummary,
    DiagnosticBundleTimeRange, DiagnosticBundleWriteSummary, DiagnosticEnvironmentReport,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
};
pub(crate) use self::redaction::fold_home_dir_paths;
