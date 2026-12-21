//! DTOs for managed two-phase turn attachment staging and expiration sweeps.

use pamu_provider_api::TurnAttachmentSource;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::model::CONTRACTS_FILE;

/// Request payload for Phase-1 staging of one attachment into the managed staging area.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum StageAttachmentInput {
    LocalFile {
        path: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
    InlineBytes {
        file_name: String,
        mime_type: Option<String>,
        data_base64: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
    Text {
        file_name: Option<String>,
        text: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
}

/// Lightweight handle returned once Phase-1 staging completes for a pending attachment.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct StagedAttachment {
    pub id: String,
    pub file_name: String,
    pub mime_type: String,
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub source: TurnAttachmentSource,
    pub thumbnail_data_url: Option<String>,
}

/// Summary of expired `.part` fragments and unclaimed staged files removed by an expiration sweep.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSweepReport {
    pub removed_parts: usize,
    pub removed_staged: usize,
}
