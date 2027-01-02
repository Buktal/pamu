//! Read-only dry-run provider API connection testing for unsaved form drafts.
//! Validates inline or vault-referenced credentials in memory, executes a zero-token
//! `GET /models` TTFB probe via `pamu_adapters::api_endpoint`, and strictly never mutates
//! `settings.json` or `secrets.enc` on success or failure.

use std::sync::Arc;

use pamu_adapters::api_endpoint::{
    ApiProtocol, ConfiguredApiEndpoint, GeminiApiEndpoint, build_gemini_models_url,
    build_models_endpoint_url, is_loopback_ollama_endpoint, probe_api_endpoint_connection,
    probe_gemini_api_connection, validate_api_base_url,
};
use pamu_agent_runtime::CommandFailureCode;
use pamu_provider_api::{
    DryRunApiCredential, ProviderConnectionAuthMode, ProviderConnectionTestStatus, ProviderKind,
    TestProviderConnectionInput, TestProviderConnectionResult, is_valid_secret_ref,
};
use zeroize::Zeroizing;

use super::instances::ProviderInstanceStoreError;
use crate::host_store::{
    secrets::{InstanceSecretStore, MAX_SECRET_VALUE_BYTES},
    settings::SettingsStore,
};

/// Returns the official default API Base URL for a dry-run probe when `base_url` is omitted.
fn default_base_url_for_dry_run(
    auth_mode: ProviderConnectionAuthMode,
    api_key_env: Option<&str>,
) -> &'static str {
    match auth_mode {
        ProviderConnectionAuthMode::AnthropicApiKey
        | ProviderConnectionAuthMode::AnthropicBearer => "https://api.anthropic.com",
        ProviderConnectionAuthMode::GeminiApiKey => "https://generativelanguage.googleapis.com",
        ProviderConnectionAuthMode::OpenAiBearer => match api_key_env.map(str::trim) {
            Some(name) if name.eq_ignore_ascii_case("OPENROUTER_API_KEY") => {
                "https://openrouter.ai/api/v1"
            }
            Some(name) if name.eq_ignore_ascii_case("DEEPSEEK_API_KEY") => {
                "https://api.deepseek.com/v1"
            }
            _ => "https://api.openai.com/v1",
        },
    }
}

/// Resolves an inline or stored `sec_*` credential strictly read-only without mutating any store.
async fn resolve_dry_run_api_key(
    settings: &SettingsStore,
    secrets: &Arc<InstanceSecretStore>,
    provider_kind: ProviderKind,
    instance_id: Option<&str>,
    credential: DryRunApiCredential,
) -> Result<Option<Zeroizing<String>>, ProviderInstanceStoreError> {
    match credential {
        DryRunApiCredential::Inline { api_key } => {
            let trimmed = api_key.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > MAX_SECRET_VALUE_BYTES {
                return Err(ProviderInstanceStoreError::invalid(
                    "凭据内容超过 16 KiB 上限",
                ));
            }
            Ok(Some(Zeroizing::new(trimmed.to_string())))
        }
        DryRunApiCredential::StoredSecret { secret_ref } => {
            if !is_valid_secret_ref(&secret_ref) {
                return Err(ProviderInstanceStoreError::invalid("无效的实例凭据引用"));
            }
            let Some(instance_id) = instance_id.map(str::trim).filter(|id| !id.is_empty()) else {
                return Err(ProviderInstanceStoreError::invalid(
                    "引用已保存密钥时必须指定 Provider 实例 ID",
                ));
            };
            let current = settings.current();
            let instance = current
                .provider_instances
                .get(instance_id)
                .ok_or_else(|| ProviderInstanceStoreError::not_found(instance_id))?;
            if instance.config.provider_kind() != provider_kind {
                return Err(ProviderInstanceStoreError::invalid(
                    "Provider 实例类型与测试请求不匹配",
                ));
            }
            if !instance
                .owned_secret_refs()
                .iter()
                .any(|owned| owned == &secret_ref)
            {
                return Err(ProviderInstanceStoreError::invalid(
                    "凭据引用不属于当前 Provider 实例",
                ));
            }
            let secrets_ref = Arc::clone(secrets);
            let ref_clone = secret_ref.clone();
            let secret_map =
                tokio::task::spawn_blocking(move || secrets_ref.get_many(&[ref_clone]))
                    .await
                    .map_err(|err| {
                        ProviderInstanceStoreError::new(
                            CommandFailureCode::IoError,
                            format!("读取凭据库失败：{err}"),
                        )
                    })??;
            Ok(secret_map
                .get(&secret_ref)
                .map(|val| val.trim())
                .filter(|val| !val.is_empty())
                .map(|val| Zeroizing::new(val.to_string())))
        }
    }
}

/// Executes a read-only zero-token dry-run `GET /models` probe against an unsaved draft config.
/// Guarantees zero writes to `settings.json` and `secrets.enc` on both success and failure.
/// Allows an empty API key strictly for loopback Ollama OpenAI-compatible endpoints.
pub async fn test_provider_connection(
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    input: TestProviderConnectionInput,
) -> Result<TestProviderConnectionResult, ProviderInstanceStoreError> {
    let resolved_api_key = resolve_dry_run_api_key(
        &settings,
        &secrets,
        input.provider_kind,
        input.instance_id.as_deref(),
        input.credential,
    )
    .await?;

    let base_url_raw = input
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            default_base_url_for_dry_run(input.auth_mode, input.api_key_env.as_deref())
        });
    let parsed_base_res = validate_api_base_url(base_url_raw);
    let allows_keyless = input.auth_mode == ProviderConnectionAuthMode::OpenAiBearer
        && parsed_base_res
            .as_ref()
            .is_ok_and(is_loopback_ollama_endpoint);

    let api_key = match resolved_api_key {
        Some(key) => key,
        None if allows_keyless => Zeroizing::new(String::new()),
        None => {
            return Ok(TestProviderConnectionResult::without_http(
                ProviderConnectionTestStatus::MissingApiKey,
            ));
        }
    };
    let Ok(parsed_base) = parsed_base_res else {
        return Ok(TestProviderConnectionResult::without_http(
            ProviderConnectionTestStatus::InvalidBaseUrl,
        ));
    };

    let secret_values = if api_key.is_empty() {
        Vec::new()
    } else {
        vec![(*api_key).clone()]
    };
    if input.auth_mode == ProviderConnectionAuthMode::GeminiApiKey {
        let models_url = build_gemini_models_url(&parsed_base);
        let endpoint = GeminiApiEndpoint {
            api_key: (*api_key).clone(),
            base_url: parsed_base,
            models_url,
        };
        return Ok(probe_gemini_api_connection(&endpoint, &secret_values).await);
    }

    let protocol = match input.auth_mode {
        ProviderConnectionAuthMode::AnthropicApiKey
        | ProviderConnectionAuthMode::AnthropicBearer => ApiProtocol::Anthropic,
        ProviderConnectionAuthMode::OpenAiBearer => ApiProtocol::OpenAi,
        ProviderConnectionAuthMode::GeminiApiKey => unreachable!("handled above"),
    };
    let Ok(models_url) = build_models_endpoint_url(&parsed_base, protocol) else {
        return Ok(TestProviderConnectionResult::without_http(
            ProviderConnectionTestStatus::InvalidBaseUrl,
        ));
    };
    let endpoint = ConfiguredApiEndpoint {
        protocol,
        api_key_env: input.api_key_env.unwrap_or_default(),
        api_key: (*api_key).clone(),
        base_url: parsed_base,
        models_url,
        auth_label: "API Key".to_string(),
        model_prefix: None,
        use_bearer_for_anthropic: matches!(
            input.auth_mode,
            ProviderConnectionAuthMode::AnthropicBearer
        ),
    };
    Ok(probe_api_endpoint_connection(&endpoint, &secret_values).await)
}
