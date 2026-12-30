//! Active OpenCode 2.x session bootstrap: connects to external or shared local servers,
//! configures session permissions and initial model, and synchronizes external MCP servers.

use std::sync::Arc;

use reqwest::Method;
use serde_json::json;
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
        response.get("model").filter(|v| !v.is_null()).cloned()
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
