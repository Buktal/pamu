//! Pi RPC session startup verification (`get_state`) and in-session hot model/thinking switching.

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{reasoning::normalize_reasoning_effort, session::NdjsonChannel};
use pamu_provider_api::{ProviderEvent, ProviderNotice, SessionContext};

use crate::{
    catalog::{
        is_valid_thinking_level, parse_available_models, resolve_model_slug_checked,
        resolve_thinking_reset_target, rpc_request,
    },
    launch_args::pi_config,
};

use super::state::Session;

/// Timeout for startup `get_state` verification and in-session control RPCs (`set_model`, `set_thinking_level`).
const CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(15);

/// Snapshot of verified startup state retrieved before entering the live turn loop.
pub(super) struct InitialSessionState {
    pub(super) native_session_id: String,
    pub(super) custom_models: Vec<pamu_provider_api::CustomModelConfig>,
    pub(super) baseline_model: Option<(String, String)>,
    pub(super) baseline_thinking: Option<String>,
    pub(super) baseline_thinking_applied: Option<String>,
}

/// Verifies `get_state` session file binding and captures baseline model/thinking defaults.
pub(super) async fn initialize_session(
    channel: &mut NdjsonChannel,
    context: &SessionContext,
) -> Result<InitialSessionState, String> {
    let state = rpc_request(
        channel,
        json!({ "type": "get_state" }),
        CONTROL_RPC_TIMEOUT,
        "Pi session initialization timed out",
    )
    .await?;

    let file = state["sessionFile"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "Pi did not return a native session file".to_string())?;
    let path = context.workspace.join(file);
    let path = dunce::canonicalize(&path).unwrap_or(path);
    let native_session_id = if let Some(expected) = context.native_session_id.as_ref() {
        let saved = PathBuf::from(expected);
        if dunce::canonicalize(&saved).unwrap_or(saved) != path {
            return Err("Pi returned an unbound session file".into());
        }
        expected.clone()
    } else {
        path.into_os_string()
            .into_string()
            .map_err(|_| "Pi session file path is not valid UTF-8".to_string())?
    };

    let baseline_model = state.get("model").and_then(|m| {
        let provider = m.get("provider")?.as_str()?.trim();
        let id = m.get("id")?.as_str()?.trim();
        (!provider.is_empty() && !id.is_empty()).then(|| (provider.to_string(), id.to_string()))
    });
    let baseline_thinking =
        normalize_reasoning_effort(state.get("thinkingLevel").and_then(Value::as_str));

    let custom_models: Vec<pamu_provider_api::CustomModelConfig> = pi_config(&context.launch.spec)
        .map(|cfg| cfg.custom_models.clone())
        .unwrap_or_default();

    Ok(InitialSessionState {
        native_session_id,
        custom_models,
        baseline_model,
        baseline_thinking_applied: baseline_thinking.clone(),
        baseline_thinking,
    })
}

impl Session {
    /// Hot-switches Pi's active model (`set_model`) and thinking level (`set_thinking_level`) in-session.
    pub(super) async fn apply_model_and_thinking(
        &mut self,
        turn_id: Uuid,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
    ) -> Result<(), String> {
        let requested_model = model_id.map(str::trim).filter(|s| !s.is_empty());
        let requested_thinking = normalize_reasoning_effort(reasoning_effort);

        match requested_model {
            Some(slug) if self.applied_model.as_deref() != Some(slug) => {
                let already_known = self
                    .reported_models
                    .iter()
                    .any(|m| format!("{}/{}", m.provider, m.model_id) == slug);
                let live_catalog_fresh = if already_known {
                    true
                } else {
                    match self.refresh_reported_models().await {
                        Ok(fresh) => fresh,
                        Err(detail) => {
                            log::warn!(
                                "pi: model catalog refresh failed while resolving `{slug}`: {detail}"
                            );
                            self.emit(ProviderEvent::Notice {
                                turn_id: Some(turn_id),
                                notice: ProviderNotice::ModelCatalogRefreshFailed { detail },
                            })
                            .await?;
                            false
                        }
                    }
                };
                let (provider, id) =
                    resolve_model_slug_checked(slug, &self.reported_models, live_catalog_fresh)?;
                self.send_set_model(&provider, &id, "Pi model switch timed out")
                    .await?;
                self.applied_model = Some(slug.to_string());
                // Pi resets thinking level to the newly selected model's default on `set_model`.
                self.applied_thinking = None;
            }
            None if self.applied_model.is_some() => {
                if let Some((provider, id)) = self.baseline_model.clone() {
                    self.send_set_model(&provider, &id, "Pi default model restore timed out")
                        .await?;
                }
                self.applied_model = None;
                self.applied_thinking = None;
            }
            _ => {}
        }

        match requested_thinking {
            Some(level)
                if is_valid_thinking_level(&level)
                    && self.applied_thinking.as_deref() != Some(level.as_str()) =>
            {
                self.send_set_thinking(&level, "Pi thinking level switch timed out")
                    .await?;
                self.applied_thinking = Some(level);
            }
            None if self.applied_thinking.is_some()
                && self.applied_thinking != self.baseline_thinking =>
            {
                if let Some(target) = resolve_thinking_reset_target(
                    self.baseline_thinking.as_deref(),
                    self.applied_thinking.as_deref(),
                ) {
                    self.send_set_thinking(&target, "Pi thinking level restore timed out")
                        .await?;
                    self.applied_thinking = self.baseline_thinking.clone();
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Sends one correlated `set_model` RPC request within the control timeout budget.
    async fn send_set_model(
        &mut self,
        provider: &str,
        model_id: &str,
        timeout_msg: &str,
    ) -> Result<(), String> {
        rpc_request(
            &mut self.channel,
            json!({ "type": "set_model", "provider": provider, "modelId": model_id }),
            CONTROL_RPC_TIMEOUT,
            timeout_msg,
        )
        .await?;
        Ok(())
    }

    /// Sends one correlated `set_thinking_level` RPC request within the control timeout budget.
    async fn send_set_thinking(&mut self, level: &str, timeout_msg: &str) -> Result<(), String> {
        rpc_request(
            &mut self.channel,
            json!({ "type": "set_thinking_level", "level": level }),
            CONTROL_RPC_TIMEOUT,
            timeout_msg,
        )
        .await?;
        Ok(())
    }

    /// Refreshes `reported_models` from Pi so multi-slash model slugs match accurately, returning
    /// `Ok(true)` when a non-empty live model list was obtained.
    async fn refresh_reported_models(&mut self) -> Result<bool, String> {
        let data = rpc_request(
            &mut self.channel,
            json!({ "type": "get_available_models" }),
            Duration::from_secs(5),
            "Pi model catalog refresh timed out",
        )
        .await?;
        let (models, reported) = parse_available_models(&data, None, &self.custom_models);
        let has_reported = !reported.is_empty();
        if has_reported {
            self.reported_models = reported;
        }
        if !models.is_empty() {
            let _ = self
                .emit(ProviderEvent::CatalogUpdated {
                    models: Some(models),
                    slash_commands: None,
                })
                .await;
        }
        Ok(has_reported)
    }
}
