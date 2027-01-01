//! Stateless auxiliary text generation via an ephemeral OpenCode 2.x session.
//! Creates a tool-denied session in an empty temporary directory, streams the reply via SSE,
//! rejects any permission/form prompt, and unconditionally deletes the session on teardown.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::json;
use tokio::time::timeout;

use pamu_adapter_support::text_gen::{combine_text_gen_prompt, truncate_utf8_bytes};
use pamu_platform::{fs_atomic::create_ephemeral_temp_dir, process::ManagedChild};
use pamu_provider_api::{
    ProviderError, ResolvedProviderLaunch, TEXT_GENERATION_MAX_OUTPUT_BYTES, TextGenerationRequest,
    TextGenerationResult,
};

use crate::{
    catalog,
    http::{self, Endpoint, ProbeError},
    local_server::{self, LocalServer, LocalServers},
    sse::Sse,
};

/// Guard keeping either a pooled shared server or an unpooled ephemeral child alive during text generation.
enum TextGenServerGuard {
    Pooled(
        #[expect(
            dead_code,
            reason = "RAII guard keeps pooled server reference alive until text generation ends"
        )]
        Arc<LocalServer>,
    ),
    Ephemeral(
        #[expect(
            dead_code,
            reason = "RAII guard keeps ephemeral child alive until text generation ends"
        )]
        ManagedChild,
    ),
}

/// Acquires an OpenCode 2.x endpoint for stateless text generation without pooling or locking `temp_dir`.
async fn acquire_text_gen_endpoint(
    servers: &Arc<LocalServers>,
    launch: &ResolvedProviderLaunch,
) -> Result<(Endpoint, Option<TextGenServerGuard>), ProbeError> {
    if let Some(url) = http::effective_server_url(&launch.spec) {
        let api = Endpoint::external(
            url,
            launch.runtime.server_password.as_deref(),
            &launch.runtime.secret_values,
        )
        .map_err(ProbeError::message)?;
        api.probe_v2_version().await?;
        return Ok((api, None));
    }

    let executable = local_server::locate(&launch.spec).map_err(ProbeError::from_cli_error)?;
    let env_fingerprint = local_server::compute_env_fingerprint(&launch.runtime.environment);
    let temp_root = std::env::temp_dir();
    let canonical_temp = dunce::canonicalize(&temp_root).unwrap_or_else(|_| temp_root.clone());
    for candidate in servers.find_running_for_instance(
        launch.effective_instance_id(),
        &executable,
        &env_fingerprint,
        &canonical_temp,
    ) {
        if candidate.is_alive(&launch.runtime.secret_values).await {
            return Ok((
                candidate.endpoint.clone(),
                Some(TextGenServerGuard::Pooled(candidate)),
            ));
        }
    }

    let (endpoint, child, _stderr) =
        local_server::launch_local_v2_server(&executable, &temp_root, launch, &[]).await?;
    Ok((endpoint, Some(TextGenServerGuard::Ephemeral(child))))
}

/// Extracts a stable block key matching OpenCode 2.x (`{assistantMessageID}:{ordinal}`),
/// falling back to `partID` / `id` / `"default"` when absent.
pub(crate) fn text_gen_block_key(data: &serde_json::Value) -> String {
    if data.get("assistantMessageID").is_some() || data.get("ordinal").is_some() {
        let msg_id = data["assistantMessageID"].as_str().unwrap_or("assistant");
        let ordinal = data["ordinal"].as_u64().unwrap_or(0);
        return format!("{msg_id}:{ordinal}");
    }
    data["partID"]
        .as_str()
        .or_else(|| data["id"].as_str())
        .unwrap_or("default")
        .to_string()
}

/// Collects text blocks from `/api/event` until `session.execution.succeeded` or `failed`.
async fn stream_ephemeral_session(
    api: &Endpoint,
    session_id: &str,
    stream: &mut Sse,
) -> Result<String, String> {
    let mut blocks: BTreeMap<String, String> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut total_bytes: usize = 0;

    while let Some(raw) = stream.next().await? {
        let event = raw.get("payload").unwrap_or(&raw);
        let kind = event["type"].as_str().unwrap_or_default();
        let data = &event["data"];
        let event_session = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str());
        if event_session != Some(session_id) {
            continue;
        }
        match kind {
            "session.text.delta" => {
                let key = text_gen_block_key(data);
                if let Some(delta) = data["delta"].as_str()
                    && total_bytes < TEXT_GENERATION_MAX_OUTPUT_BYTES
                {
                    if !blocks.contains_key(&key) {
                        order.push(key.clone());
                    }
                    blocks.entry(key).or_default().push_str(delta);
                    total_bytes = total_bytes.saturating_add(delta.len());
                }
            }
            "session.text.ended" => {
                let key = text_gen_block_key(data);
                if let Some(text) = data["text"].as_str() {
                    if !blocks.contains_key(&key) {
                        order.push(key.clone());
                    }
                    blocks.insert(
                        key,
                        truncate_utf8_bytes(text, TEXT_GENERATION_MAX_OUTPUT_BYTES),
                    );
                }
            }
            "permission.asked" => {
                if let Some(perm_id) = data["id"].as_str() {
                    let _ = crate::interaction::reply_permission(
                        api, session_id, perm_id, "reject", None,
                    )
                    .await;
                }
            }
            "form.created" => {
                if let Some(form_id) = data["form"]["id"].as_str() {
                    let _ = api
                        .call_raw(
                            Method::DELETE,
                            &["api", "session", session_id, "form", form_id],
                            &[],
                            None,
                            Duration::from_secs(5),
                        )
                        .await;
                }
            }
            "session.execution.succeeded" => {
                let joined = order
                    .iter()
                    .filter_map(|k| blocks.get(k))
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("");
                return Ok(truncate_utf8_bytes(
                    &joined,
                    TEXT_GENERATION_MAX_OUTPUT_BYTES,
                ));
            }
            "session.execution.failed" => {
                let msg = data["error"]
                    .as_str()
                    .or_else(|| data["error"]["message"].as_str())
                    .unwrap_or("OpenCode text generation failed");
                return Err(msg.to_string());
            }
            _ => {}
        }
    }
    Err("OpenCode event stream closed before text generation finished".into())
}

/// RAII drop guard deleting an ephemeral OpenCode session if the future is cancelled mid-stream,
/// keeping `server_guard` alive until the spawned async `DELETE` finishes.
struct EphemeralSessionGuard {
    api: Endpoint,
    session_id: String,
    server_guard: Option<TextGenServerGuard>,
    armed: bool,
}

impl EphemeralSessionGuard {
    /// Arms a new cleanup guard for `session_id` on `api`, taking ownership of `server_guard`.
    fn new(api: Endpoint, session_id: String, server_guard: Option<TextGenServerGuard>) -> Self {
        Self {
            api,
            session_id,
            server_guard,
            armed: true,
        }
    }

    /// Disarms the guard after explicit async deletion has already completed and drops `server_guard`.
    fn disarm(&mut self) {
        self.armed = false;
        self.server_guard = None;
    }
}

impl Drop for EphemeralSessionGuard {
    /// Spawns a best-effort async session DELETE when dropped early due to cancellation.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let api = self.api.clone();
        let session_id = self.session_id.clone();
        let server_guard = self.server_guard.take();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = api
                    .call_raw(
                        Method::DELETE,
                        &["api", "session", &session_id],
                        &[],
                        None,
                        Duration::from_secs(5),
                    )
                    .await;
                drop(server_guard);
            });
        }
    }
}

/// Runs a stateless OpenCode 2.x text generation call and deletes the ephemeral session afterward.
pub(crate) async fn run_generate_text(
    request: TextGenerationRequest,
    launch: ResolvedProviderLaunch,
    servers: Arc<LocalServers>,
) -> Result<TextGenerationResult, ProviderError> {
    let temp_dir = create_ephemeral_temp_dir("pamu-textgen-").map_err(|err| {
        ProviderError::ConnectionFailed(format!("Failed to create temp directory: {err}"))
    })?;
    let directory = temp_dir
        .path()
        .to_str()
        .ok_or_else(|| ProviderError::ConnectionFailed("Temp path is not valid UTF-8".into()))?
        .to_string();

    let (api, server_guard) = acquire_text_gen_endpoint(&servers, &launch)
        .await
        .map_err(|err| ProviderError::ConnectionFailed(err.message))?;
    let mut stream = api
        .events()
        .await
        .map_err(ProviderError::ConnectionFailed)?;

    let model_ref = request
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(|id| catalog::parse_model_ref(id, request.reasoning_effort.as_deref()))
        .transpose()
        .map_err(ProviderError::InvalidConfig)?;

    let mut body = json!({
        "location": { "directory": directory },
        "permissions": [{ "action": "*", "resource": "*", "effect": "ask" }],
    });
    if let Some(model) = model_ref {
        body["model"] = model;
    }
    let created = api
        .call(Method::POST, &["api", "session"], Some(body))
        .await
        .map_err(ProviderError::Protocol)?;
    let session_id = created["id"]
        .as_str()
        .ok_or_else(|| ProviderError::Protocol("OpenCode did not return session ID".into()))?
        .to_string();
    let mut session_guard =
        EphemeralSessionGuard::new(api.clone(), session_id.clone(), server_guard);

    let combined_prompt = combine_text_gen_prompt(&request.system_prompt, &request.user_prompt);

    let outcome = timeout(request.timeout, async {
        api.call_raw(
            Method::POST,
            &["api", "session", &session_id, "prompt"],
            &[],
            Some(json!({ "text": combined_prompt })),
            Duration::from_secs(15),
        )
        .await
        .map_err(http::HttpError::into_message)?;
        stream_ephemeral_session(&api, &session_id, &mut stream).await
    })
    .await;

    let _ = api
        .call_raw(
            Method::DELETE,
            &["api", "session", &session_id],
            &[],
            None,
            Duration::from_secs(5),
        )
        .await;
    session_guard.disarm();

    let raw = match outcome {
        Ok(Ok(text)) => text,
        Ok(Err(err)) => return Err(ProviderError::Protocol(err)),
        Err(_) => {
            return Err(ProviderError::Protocol(
                "OpenCode text generation timed out".into(),
            ));
        }
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::Protocol(
            "OpenCode returned empty text generation output".into(),
        ));
    }
    Ok(TextGenerationResult {
        text: truncate_utf8_bytes(trimmed, TEXT_GENERATION_MAX_OUTPUT_BYTES),
    })
}
