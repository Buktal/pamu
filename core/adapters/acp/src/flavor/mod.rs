//! Extension seam separating generic local-command ACP execution from vendor-specific
//! ACP flavor crates (such as `pamu-adapter-antigravity`).

mod auth;
mod capabilities;
pub(crate) mod local;

pub use crate::catalog::{AcpCatalogProbeOptions, AcpCatalogProbeResult, probe_acp_catalog};
pub(crate) use auth::authenticate_via_acp;
pub use auth::{derive_acp_auth_status, extract_acp_auth_methods};
pub use capabilities::{
    ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor,
    GENERIC_ACP_BASELINE_CAPABILITIES, GENERIC_ACP_NATIVE_CONFIG_NOTICE_RULES, ResolvedAcpCommand,
    build_initialize_request, negotiate_initialize_capabilities,
    refine_capabilities_with_slash_commands,
};
pub use local::{GenericLocalFlavor, build_spawn_command, resolve_acp_entry};
