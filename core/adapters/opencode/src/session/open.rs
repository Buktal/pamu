//! Active OpenCode 2.x session bootstrap: connects to external or shared local servers,
//! configures session permissions and initial model, and synchronizes external MCP servers.

use std::{sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::Instant};

use pamu_provider_api::{ProviderEvent, SessionContext};

use super::dispatch::apply_session_model;
use super::mcp::sync_external_mcp_servers;
use super::reconnect::SseReconnectPolicy;
use super::state::Session;
use crate::{
    RemoteMcpRegistry, catalog,
    http::{self, Endpoint},
    interaction,
    local_server::{self, LocalServer, LocalServers},
    subagents::OpenCodeSubagentTracker,
};

/// Connects to a remote OpenCode 2.x endpoint or acquires a policy-matched local managed server.
async fn connect_session_endpoint(
    context: &SessionContext,
    servers: &Arc<LocalServers>,
) -> Result<(Endpoint, Option<Arc<LocalServer>>), String> {
    if let Some(url) = http::effective_server_url(&context.launch.spec) {
        let api = Endpoint::external(
            url,
            context.launch.runtime.server_password.as_deref(),
            &context.launch.runtime.secret_values,
        )?;
        api.probe_v2_version()
            .await
            .map_err(|error| error.message)?;
        return Ok((api, None));
    }
    let policy_hash = pamu_provider_api::compute_session_mcp_policy_hash(&context.workspace_trust);
    let server = local_server::acquire_local_server(
        servers,
        &context.launch,
        &context.workspace,
        &policy_hash,
        &context.workspace_trust.disabled_workspace_mcp_names,
    )
    .await
    .map_err(|error| error.message)?;
    Ok((server.endpoint.clone(), Some(server)))
}

/// Opens or resumes an OpenCode 2.x session against a remote server or shared local server.
pub(crate) async fn open(
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    servers: &Arc<LocalServers>,
    remote_mcp_registry: &Arc<RemoteMcpRegistry>,
) -> Result<(Session, Option<Arc<LocalServer>>), String> {
    let (api, server) = connect_session_endpoint(&context, servers).await?;

    let directory = context
        .workspace
        .to_str()
        .ok_or("Workspace path is not valid UTF-8")?
        .to_string();
    let stream = api.events().await?;
    let stream_opened_at = Instant::now();

    let initial_model_ref = context
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|model_id| catalog::parse_model_ref(model_id, context.reasoning_effort.as_deref()))
        .transpose()?;

    let has_initial_model = initial_model_ref.is_some();
    let permissions = interaction::session_permission_rules(context.permission_mode);
    let response = if let Some(id) = context.native_session_id.as_deref() {
        let existing = api.call(Method::GET, &["api", "session", id], None).await?;
        api.call(
            Method::PATCH,
            &["api", "session", id],
            Some(json!({ "permissions": permissions })),
        )
        .await
        .map_err(|err| format!("Failed to restore OpenCode session permissions: {err}"))?;
        if let Some(ref model_ref) = initial_model_ref {
            apply_session_model(&api, id, model_ref)
                .await
                .map_err(|err| format!("Failed to restore OpenCode session model: {err}"))?;
        }
        existing
    } else {
        let mut body = json!({
            "location": { "directory": directory },
            "permissions": permissions,
        });
        if let Some(model_ref) = initial_model_ref {
            body["model"] = model_ref;
        }
        api.call(Method::POST, &["api", "session"], Some(body))
            .await?
    };

    let id = response["id"]
        .as_str()
        .ok_or("OpenCode did not return a native session ID")?;
    if context
        .native_session_id
        .as_deref()
        .is_some_and(|expected| expected != id)
    {
        return Err("OpenCode returned an unbound session".into());
    }

    let remote_mcp_lease =
        sync_external_mcp_servers(&api, &context, &events, remote_mcp_registry).await?;

    let default_model_ref = if !has_initial_model {
        response
            .get("model")
            .and_then(|v| normalize_model_ref(v, None))
    } else {
        None
    };

    let session = Session {
        api,
        stream,
        stream_opened_at,
        sse_reconnect: SseReconnectPolicy::default(),
        id: id.into(),
        workspace: context.workspace,
        directory,
        active_permission_mode: context.permission_mode,
        active_model: (context.model_id, context.reasoning_effort),
        default_model_ref,
        known_commands: None,
        subagents: OpenCodeSubagentTracker::default(),
        events,
        turn: None,
        _remote_mcp_lease: remote_mcp_lease,
    };
    Ok((session, server))
}

/// Validates and normalizes an OpenCode 2.x `ModelRef` from either `"provider/model"` or
/// `{ "providerID": "...", "id": "..." }`, attaching optional `variant` without ever producing `null`.
pub(crate) fn normalize_model_ref(value: &Value, variant: Option<&str>) -> Option<Value> {
    let trimmed_variant = variant.map(str::trim).filter(|v| !v.is_empty());
    if let Some(raw) = value.as_str() {
        return catalog::parse_model_ref(raw, trimmed_variant).ok();
    }
    let obj = value.as_object()?;
    let provider_id = obj
        .get("providerID")
        .or_else(|| obj.get("providerId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let id = obj
        .get("id")
        .or_else(|| obj.get("modelID"))
        .or_else(|| obj.get("modelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let mut normalized = json!({
        "providerID": provider_id,
        "id": id,
    });
    if let Some(v) = trimmed_variant {
        normalized["variant"] = json!(v);
    }
    Some(normalized)
}

/// Extracts a valid default `ModelRef` from a `GET /api/config` JSON response.
pub(crate) fn extract_default_model_from_config(payload: &Value) -> Option<Value> {
    let root = http::unwrap_data_ref(payload);
    for key in ["model", "defaultModel", "default_model"] {
        if let Some(found) = root.get(key).and_then(|v| normalize_model_ref(v, None)) {
            return Some(found);
        }
    }
    None
}

/// Extracts a valid default `ModelRef` from a `GET /api/provider` JSON response.
pub(crate) fn extract_default_model_from_providers(payload: &Value) -> Option<Value> {
    if let Some(defaults) = payload.get("default").and_then(Value::as_object) {
        let preferred_provider =
            payload
                .get("connected")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .find(|pid| defaults.contains_key(*pid))
                });
        if let Some(pid) = preferred_provider
            && let Some(mid) = defaults
                .get(pid)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return Some(json!({ "providerID": pid, "id": mid }));
        }
        for (pid, val) in defaults {
            if let Some(mid) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                return Some(json!({ "providerID": pid, "id": mid }));
            }
        }
    }
    let entries = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())?;
    for entry in entries {
        let pid = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        for key in ["defaultModel", "default_model"] {
            let Some(val) = entry.get(key) else {
                continue;
            };
            if let Some(found) = normalize_model_ref(val, None) {
                return Some(found);
            }
            if let (Some(pid), Some(mid)) =
                (pid, val.as_str().map(str::trim).filter(|s| !s.is_empty()))
            {
                return Some(json!({ "providerID": pid, "id": mid }));
            }
        }
    }
    None
}

/// Extracts a valid default `ModelRef` from `GET /api/model`, preferring an explicitly marked
/// default model before falling back to the first valid catalog entry.
pub(crate) fn extract_default_model_from_catalog(payload: &Value) -> Option<Value> {
    let entries = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.as_array())?;
    let mut first_valid: Option<Value> = None;
    for entry in entries {
        let Some(candidate) = normalize_model_ref(entry, None) else {
            continue;
        };
        if entry.get("default").and_then(Value::as_bool) == Some(true)
            || entry.get("isDefault").and_then(Value::as_bool) == Some(true)
        {
            return Some(candidate);
        }
        if first_valid.is_none() {
            first_valid = Some(candidate);
        }
    }
    first_valid
}

/// Queries OpenCode server config, provider defaults, and model catalog to resolve a valid default `ModelRef`.
pub(super) async fn fetch_default_model_ref(api: &Endpoint, directory: &str) -> Option<Value> {
    let query = [("location[directory]", directory)];
    let budget = Duration::from_secs(5);
    if let Ok(cfg) = api
        .call_raw(Method::GET, &["api", "config"], &query, None, budget)
        .await
        && let Some(found) = extract_default_model_from_config(&cfg)
    {
        return Some(found);
    }
    if let Ok(providers) = api
        .call_raw(Method::GET, &["api", "provider"], &query, None, budget)
        .await
        && let Some(found) = extract_default_model_from_providers(&providers)
    {
        return Some(found);
    }
    if let Ok(models) = api
        .call_raw(Method::GET, &["api", "model"], &query, None, budget)
        .await
        && let Some(found) = extract_default_model_from_catalog(&models)
    {
        return Some(found);
    }
    None
}
