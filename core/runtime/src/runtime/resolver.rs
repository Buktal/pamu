//! Provider instance resolution strategy bridging host-managed `ProviderInstanceResolver`
//! catalogs and the built-in default resolver used by standalone `AgentRuntime::open` callers.
//! Eliminates `Option::None` resolver branches across runtime orchestration paths.

use std::{collections::BTreeMap, sync::Arc};

use pamu_provider_api::{
    ProviderAccentColor, ProviderAdapter, ProviderInstanceDescriptor, ProviderInstanceResolver,
    ProviderSettings, ResolvedProviderInstance,
};

use crate::{RuntimeError, error::RuntimeCoreError, model::Thread};

/// Resolved thread-creation settings and instance metadata produced before adapter normalization.
pub(super) struct ResolvedThreadInstance {
    pub sanitized_settings: ProviderSettings,
    pub instance_id: String,
    pub display_name: Option<String>,
    pub accent_color: Option<ProviderAccentColor>,
}

/// Internal non-optional instance resolution contract stored on `RuntimeInner`.
pub(super) trait RuntimeInstanceResolver: Send + Sync {
    /// Resolves an explicit `instance_id` for `probe_instance` and `list_instance_catalog`.
    fn resolve_instance(&self, instance_id: &str)
    -> Result<ResolvedProviderInstance, RuntimeError>;

    /// Hydrates ad-hoc `ProviderSettings` for `probe` and `list_provider_catalog`.
    fn hydrate_settings(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError>;

    /// Resolves sanitized settings and instance metadata when creating a new thread.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderSettings,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError>;

    /// Resolves hydrated runtime settings immediately before dispatching a turn for `record`.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ProviderSettings, RuntimeError>;

    /// Resolves the target provider instance for forking a historical or active segment of `source_thread`.
    fn resolve_for_fork(
        &self,
        target_instance_id: &str,
        source_thread: &Thread,
    ) -> Result<ResolvedProviderInstance, RuntimeError>;

    /// Reports whether `instance_id` currently exists so threads can annotate `instance_deleted`.
    fn instance_exists(&self, instance_id: &str) -> bool;

    /// Lists secret-free descriptors for all configured provider instances.
    fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor>;
}

/// Adapts a host-supplied `ProviderInstanceResolver` into `RuntimeInstanceResolver`.
pub(super) struct HostInstanceResolver {
    inner: Arc<dyn ProviderInstanceResolver>,
}

impl HostInstanceResolver {
    /// Wraps a host `ProviderInstanceResolver` for authoritative instance resolution.
    pub(super) fn new(inner: Arc<dyn ProviderInstanceResolver>) -> Self {
        Self { inner }
    }

    /// Maps a failed `resolve` call to `ProviderAuthFailed` when the instance exists, else `not_found_err`.
    fn classify_resolve_error(
        &self,
        instance_id: &str,
        err: String,
        not_found_err: impl FnOnce() -> RuntimeError,
    ) -> RuntimeError {
        if self.inner.exists(instance_id) {
            RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(err))
        } else {
            not_found_err()
        }
    }
}

impl RuntimeInstanceResolver for HostInstanceResolver {
    /// Resolves `instance_id` against the host catalog, preserving hydration failures for existing instances.
    fn resolve_instance(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        self.inner.resolve(instance_id).map_err(|err| {
            self.classify_resolve_error(instance_id, err, || {
                RuntimeError::Core(RuntimeCoreError::ProviderInstanceNotFound(
                    instance_id.into(),
                ))
            })
        })
    }

    /// Hydrates runtime secrets and `data_dir` from the host catalog when `settings` references an instance.
    fn hydrate_settings(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError> {
        let lookup_id = settings.effective_instance_id();
        match self.inner.resolve(lookup_id) {
            Ok(resolved) => Ok(resolved.runtime_settings),
            Err(err) if self.inner.exists(lookup_id) => Err(RuntimeError::Core(
                RuntimeCoreError::ProviderAuthFailed(err),
            )),
            Err(_) if settings.instance_id.is_some() => Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(lookup_id.into()),
            )),
            Err(_) => Ok(settings),
        }
    }

    /// Resolves and checks enabled status for a new thread's target provider instance.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderSettings,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError> {
        let lookup_id = requested_instance_id
            .as_deref()
            .unwrap_or(&input_provider.provider);
        let resolved = self.inner.resolve(lookup_id).map_err(|err| {
            self.classify_resolve_error(lookup_id, err, || {
                RuntimeError::Core(RuntimeCoreError::ProviderInstanceNotFound(lookup_id.into()))
            })
        })?;
        if !resolved.enabled {
            return Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
            ));
        }
        Ok(ResolvedThreadInstance {
            sanitized_settings: resolved.sanitized_settings,
            instance_id: resolved.instance_id,
            display_name: Some(resolved.display_name),
            accent_color: resolved.accent_color,
        })
    }

    /// Resolves hydrated runtime settings for an existing thread, rejecting deleted, broken, or disabled instances.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ProviderSettings, RuntimeError> {
        let resolved = self.inner.resolve(&record.instance_id).map_err(|err| {
            self.classify_resolve_error(&record.instance_id, err, || {
                let label = record
                    .instance_display_name
                    .clone()
                    .unwrap_or_else(|| record.instance_id.clone());
                RuntimeError::Core(RuntimeCoreError::ProviderInstanceDeleted(label))
            })
        })?;
        if !resolved.enabled {
            return Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
            ));
        }
        Ok(resolved.runtime_settings)
    }

    /// Resolves the target provider instance for a fork segment, surfacing hydration failures for existing instances.
    fn resolve_for_fork(
        &self,
        target_instance_id: &str,
        _source_thread: &Thread,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        let resolved = self.inner.resolve(target_instance_id).map_err(|err| {
            self.classify_resolve_error(target_instance_id, err, || {
                RuntimeError::SessionOps(
                    crate::error::SessionOpsError::ForkSourceInstanceUnavailable,
                )
            })
        })?;
        if !resolved.enabled {
            return Err(RuntimeError::SessionOps(
                crate::error::SessionOpsError::ForkSourceInstanceUnavailable,
            ));
        }
        Ok(resolved)
    }

    /// Checks whether `instance_id` still exists in the host catalog.
    fn instance_exists(&self, instance_id: &str) -> bool {
        self.inner.exists(instance_id)
    }

    /// Lists secret-free descriptors from the host provider instance catalog.
    fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        self.inner.list_descriptors()
    }
}

/// Built-in default `ProviderInstanceResolver` automatically wired by `AgentRuntime::open`,
/// `open_with_options`, and `open_with_quota`.
/// Via `ProviderInstanceResolver`, it resolves each registered provider adapter ID into an
/// enabled default instance; standalone inline `ProviderSettings` passthrough is applied only
/// when used as the runtime's default resolver (not when wrapped in `open_with_resolver`).
#[derive(Clone, Debug, Default)]
pub struct DefaultProviderInstanceResolver {
    providers: BTreeMap<String, String>,
}

impl DefaultProviderInstanceResolver {
    /// Builds a default resolver indexed by the registered provider adapters' IDs and display names.
    pub fn from_providers(providers: &BTreeMap<&'static str, Arc<dyn ProviderAdapter>>) -> Self {
        let map = providers
            .iter()
            .map(|(id, adapter)| ((*id).to_string(), adapter.description().name.to_string()))
            .collect();
        Self { providers: map }
    }
}

impl ProviderInstanceResolver for DefaultProviderInstanceResolver {
    /// Resolves a registered provider ID into an enabled default `ResolvedProviderInstance`.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        let display_name = self
            .providers
            .get(instance_id)
            .ok_or_else(|| format!("Provider instance '{instance_id}' not found"))?;
        let mut settings = ProviderSettings::new(instance_id);
        settings.instance_id = Some(instance_id.to_string());
        Ok(ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: display_name.clone(),
            accent_color: None,
            enabled: true,
            sanitized_settings: settings.clone(),
            runtime_settings: settings,
        })
    }

    /// Returns whether `instance_id` matches a registered provider adapter.
    fn exists(&self, instance_id: &str) -> bool {
        self.providers.contains_key(instance_id)
    }

    /// Lists secret-free descriptors for all registered standalone providers.
    fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        self.providers
            .iter()
            .map(|(id, name)| ProviderInstanceDescriptor {
                instance_id: id.clone(),
                display_name: name.clone(),
                provider: id.clone(),
                enabled: true,
            })
            .collect()
    }
}

impl RuntimeInstanceResolver for DefaultProviderInstanceResolver {
    /// Resolves `instance_id` against the registered provider table.
    fn resolve_instance(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        <Self as ProviderInstanceResolver>::resolve(self, instance_id).map_err(|_| {
            RuntimeError::Core(RuntimeCoreError::ProviderInstanceNotFound(
                instance_id.into(),
            ))
        })
    }

    /// Preserves caller-supplied ad-hoc `ProviderSettings` verbatim in standalone mode.
    fn hydrate_settings(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError> {
        Ok(settings)
    }

    /// Sanitizes caller-supplied `input_provider` and assigns an effective `instance_id`.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderSettings,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError> {
        let fallback_id = requested_instance_id.unwrap_or_else(|| input_provider.provider.clone());
        let mut sanitized_settings = input_provider.sanitized();
        sanitized_settings.instance_id = Some(fallback_id.clone());
        Ok(ResolvedThreadInstance {
            sanitized_settings,
            instance_id: fallback_id,
            display_name: None,
            accent_color: None,
        })
    }

    /// Returns the thread's persisted inline `ProviderSettings` in standalone mode.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ProviderSettings, RuntimeError> {
        Ok(record.provider.clone())
    }

    /// Resolves the target provider instance for forking in standalone mode, preserving inline
    /// `source_thread.provider` settings when forking the thread's active instance.
    fn resolve_for_fork(
        &self,
        target_instance_id: &str,
        source_thread: &Thread,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        if target_instance_id == source_thread.instance_id {
            let display_name = source_thread
                .instance_display_name
                .clone()
                .or_else(|| {
                    self.providers
                        .get(&source_thread.provider.provider)
                        .cloned()
                })
                .unwrap_or_else(|| target_instance_id.to_string());
            return Ok(ResolvedProviderInstance {
                instance_id: target_instance_id.to_string(),
                display_name,
                accent_color: source_thread.instance_accent_color,
                enabled: true,
                sanitized_settings: source_thread.provider.sanitized(),
                runtime_settings: source_thread.provider.clone(),
            });
        }
        <Self as ProviderInstanceResolver>::resolve(self, target_instance_id).map_err(|_| {
            RuntimeError::SessionOps(crate::error::SessionOpsError::ForkSourceInstanceUnavailable)
        })
    }

    /// Reports inline-configured standalone threads as never deleted.
    fn instance_exists(&self, _instance_id: &str) -> bool {
        true
    }

    /// Lists descriptors for all registered standalone providers.
    fn list_descriptors(&self) -> Vec<ProviderInstanceDescriptor> {
        <Self as ProviderInstanceResolver>::list_descriptors(self)
    }
}
