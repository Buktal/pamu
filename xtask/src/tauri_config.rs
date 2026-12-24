//! Single typed loader for `tauri.conf.json` shared across `xtask` signing, manifest,
//! and desktop packaging subcommands.

use std::{fs, path::Path};

use serde::Deserialize;

/// Typed projection of `tauri.conf.json` covering metadata and updater public key fields.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TauriConfig {
    #[serde(rename = "productName", default)]
    pub product_name: Option<String>,
    #[serde(default)]
    pub identifier: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub plugins: TauriPluginsConfig,
}

/// Typed `plugins` section inside `tauri.conf.json`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TauriPluginsConfig {
    #[serde(default)]
    pub updater: TauriUpdaterConfig,
}

/// Typed `plugins.updater` section inside `tauri.conf.json`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TauriUpdaterConfig {
    #[serde(default)]
    pub pubkey: Option<String>,
}

impl TauriConfig {
    /// Parses `tauri.conf.json` from `path` with contextual error reporting.
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path)
            .map_err(|err| format!("Failed to read Tauri config at {}: {err}", path.display()))?;
        serde_json::from_str(&raw)
            .map_err(|err| format!("Failed to parse Tauri config {}: {err}", path.display()))
    }

    /// Returns the required `productName` field.
    pub fn required_product_name(&self) -> Result<&str, String> {
        self.product_name
            .as_deref()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "Missing string field \"productName\" in tauri.conf.json".to_string())
    }

    /// Returns the required `identifier` field.
    pub fn required_identifier(&self) -> Result<&str, String> {
        self.identifier
            .as_deref()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "Missing string field \"identifier\" in tauri.conf.json".to_string())
    }

    /// Returns the required `version` field.
    pub fn required_version(&self) -> Result<&str, String> {
        self.version
            .as_deref()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "Missing string field \"version\" in tauri.conf.json".to_string())
    }

    /// Returns the optional `plugins.updater.pubkey` string slice.
    pub fn updater_pubkey(&self) -> &str {
        self.plugins.updater.pubkey.as_deref().unwrap_or("")
    }
}
