//! Provider instance resolution strategy bridging host-managed `ProviderInstanceResolver`
//! catalogs and the built-in default resolver used by standalone `AgentRuntime::open` callers.
//! Eliminates `Option::None` resolver branches across runtime orchestration paths.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex as StdMutex},
};

use tokio::sync::watch;

use pamu_provider_api::{
    InstancePricingPolicy, InstanceResolveError, ProviderAccentColor, ProviderAdapter,
    ProviderInstanceDescriptor, ProviderInstanceResolver, ProviderLaunchSpec,
    ResolvedProviderInstance, ResolvedProviderLaunch,
};

use crate::{RuntimeError, error::RuntimeCoreError, model::Thread};

/// Resolved thread-creation launch spec and instance metadata produced before adapter normalization.
pub(crate) struct ResolvedThreadInstance {
    pub sanitized_spec: ProviderLaunchSpec,
    pub instance_id: String,
    pub display_name: Option<String>,
    pub accent_color: Option<ProviderAccentColor>,
}

/// Internal non-optional instance resolution contract stored on `RuntimeInner`.
pub(crate) trait RuntimeInstanceResolver: Send + Sync {
    /// Resolves an explicit `instance_id` for `probe_instance` and `list_instance_catalog`.
    fn resolve_instance(&self, instance_id: &str)
    -> Result<ResolvedProviderInstance, RuntimeError>;

    /// Hydrates an ad-hoc `ProviderLaunchSpec` for `probe` and `list_provider_catalog`.
    fn hydrate_launch(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError>;

    /// Resolves a sanitized launch spec and instance metadata when creating a new thread.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderLaunchSpec,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError>;

    /// Resolves a hydrated runtime launch immediately before dispatching a turn for `record`.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ResolvedProviderLaunch, RuntimeError>;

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

    /// Resolves secret-free pricing overrides and loopback status for `instance_id`.
    fn resolve_pricing_policy(&self, instance_id: &str) -> Option<InstancePricingPolicy>;

    /// Lists secret-free pricing policies across all configured provider instances.
    fn list_pricing_policies(&self) -> HashMap<String, InstancePricingPolicy>;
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
}

impl RuntimeInstanceResolver for HostInstanceResolver {
    /// Resolves `instance_id` against the host catalog using typed `InstanceResolveError` variants.
    fn resolve_instance(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        self.inner.resolve(instance_id).map_err(|err| match err {
            InstanceResolveError::NotFound(_) => RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceNotFound(instance_id.into()),
            ),
            InstanceResolveError::Disabled(name) => {
                RuntimeError::Core(RuntimeCoreError::ProviderInstanceDisabled(name))
            }
            InstanceResolveError::Invalid(detail) => {
                RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(detail))
            }
        })
    }

    /// Hydrates runtime secrets and `data_dir` from the host catalog when `spec` references an instance.
    fn hydrate_launch(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError> {
        let lookup_id = spec.effective_instance_id();
        match self.inner.resolve(lookup_id) {
            Ok(resolved) => Ok(resolved.runtime_launch),
            Err(InstanceResolveError::Disabled(name)) => Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(name),
            )),
            Err(InstanceResolveError::Invalid(detail)) => Err(RuntimeError::Core(
                RuntimeCoreError::ProviderAuthFailed(detail),
            )),
            Err(InstanceResolveError::NotFound(_)) if spec.instance_id.is_some() => Err(
                RuntimeError::Core(RuntimeCoreError::ProviderInstanceNotFound(lookup_id.into())),
            ),
            Err(InstanceResolveError::NotFound(_)) => Ok(ResolvedProviderLaunch::from_spec(spec)),
        }
    }

    /// Resolves and checks enabled status for a new thread's target provider instance.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderLaunchSpec,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError> {
        let lookup_id = requested_instance_id
            .as_deref()
            .unwrap_or(&input_provider.provider);
        let resolved = self.resolve_instance(lookup_id)?;
        if !resolved.enabled {
            return Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
            ));
        }
        Ok(ResolvedThreadInstance {
            sanitized_spec: resolved.sanitized_spec,
            instance_id: resolved.instance_id,
            display_name: Some(resolved.display_name),
            accent_color: resolved.accent_color,
        })
    }

    /// Resolves a hydrated runtime launch for an existing thread, rejecting deleted, broken, or disabled instances.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ResolvedProviderLaunch, RuntimeError> {
        let resolved = self
            .inner
            .resolve(&record.instance_id)
            .map_err(|err| match err {
                InstanceResolveError::NotFound(_) => {
                    let label = record
                        .instance_display_name
                        .clone()
                        .unwrap_or_else(|| record.instance_id.clone());
                    RuntimeError::Core(RuntimeCoreError::ProviderInstanceDeleted(label))
                }
                InstanceResolveError::Disabled(name) => {
                    RuntimeError::Core(RuntimeCoreError::ProviderInstanceDisabled(name))
                }
                InstanceResolveError::Invalid(detail) => {
                    RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(detail))
                }
            })?;
        if !resolved.enabled {
            return Err(RuntimeError::Core(
                RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
            ));
        }
        Ok(resolved.runtime_launch)
    }

    /// Resolves the target provider instance for a fork segment, surfacing hydration failures for existing instances.
    fn resolve_for_fork(
        &self,
        target_instance_id: &str,
        _source_thread: &Thread,
    ) -> Result<ResolvedProviderInstance, RuntimeError> {
        let resolved = self
            .inner
            .resolve(target_instance_id)
            .map_err(|err| match err {
                InstanceResolveError::NotFound(_) | InstanceResolveError::Disabled(_) => {
                    RuntimeError::SessionOps(
                        crate::error::SessionOpsError::ForkSourceInstanceUnavailable,
                    )
                }
                InstanceResolveError::Invalid(detail) => {
                    RuntimeError::Core(RuntimeCoreError::ProviderAuthFailed(detail))
                }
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

    /// Resolves secret-free pricing overrides and loopback status from the host catalog.
    fn resolve_pricing_policy(&self, instance_id: &str) -> Option<InstancePricingPolicy> {
        self.inner.resolve_pricing_policy(instance_id)
    }

    /// Lists secret-free pricing policies across all host-configured instances.
    fn list_pricing_policies(&self) -> HashMap<String, InstancePricingPolicy> {
        self.inner.list_pricing_policies()
    }
}

/// Built-in default `ProviderInstanceResolver` automatically wired by `AgentRuntime::open`
/// and `RuntimeBuilder`.
/// Via `ProviderInstanceResolver`, it resolves each registered provider adapter ID into an
/// enabled default instance; standalone inline `ProviderLaunchSpec` passthrough is applied only
/// when used as the runtime's default resolver (not when supplied to `RuntimeBuilder`).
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
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, InstanceResolveError> {
        let display_name = self
            .providers
            .get(instance_id)
            .ok_or_else(|| InstanceResolveError::NotFound(instance_id.to_string()))?;
        let mut spec = ProviderLaunchSpec::new(instance_id);
        spec.instance_id = Some(instance_id.to_string());
        Ok(ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: display_name.clone(),
            accent_color: None,
            enabled: true,
            runtime_launch: ResolvedProviderLaunch::from_spec(spec.clone()),
            sanitized_spec: spec,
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

    /// Wraps caller-supplied ad-hoc `ProviderLaunchSpec` verbatim in standalone mode.
    fn hydrate_launch(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError> {
        Ok(ResolvedProviderLaunch::from_spec(spec))
    }

    /// Sanitizes caller-supplied `input_provider` and assigns an effective `instance_id`.
    fn resolve_for_create_thread(
        &self,
        input_provider: ProviderLaunchSpec,
        requested_instance_id: Option<String>,
    ) -> Result<ResolvedThreadInstance, RuntimeError> {
        let fallback_id = requested_instance_id.unwrap_or_else(|| input_provider.provider.clone());
        let mut sanitized_spec = input_provider.sanitized();
        sanitized_spec.instance_id = Some(fallback_id.clone());
        Ok(ResolvedThreadInstance {
            sanitized_spec,
            instance_id: fallback_id,
            display_name: None,
            accent_color: None,
        })
    }

    /// Returns the thread's persisted inline `ProviderLaunchSpec` wrapped for execution in standalone mode.
    fn resolve_for_turn(&self, record: &Thread) -> Result<ResolvedProviderLaunch, RuntimeError> {
        Ok(ResolvedProviderLaunch::from_spec(record.provider.clone()))
    }

    /// Resolves the target provider instance for forking in standalone mode, preserving inline
    /// `source_thread.provider` spec when forking the thread's active instance.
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
                sanitized_spec: source_thread.provider.sanitized(),
                runtime_launch: ResolvedProviderLaunch::from_spec(source_thread.provider.clone()),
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

    /// Returns `None` in standalone mode where no host instance pricing overrides are configured.
    fn resolve_pricing_policy(&self, _instance_id: &str) -> Option<InstancePricingPolicy> {
        None
    }

    /// Returns an empty policy map in standalone mode.
    fn list_pricing_policies(&self) -> HashMap<String, InstancePricingPolicy> {
        HashMap::new()
    }
}

/// Per-instance coordination state ensuring foreground session startups preempt and suppress
/// background probes for the same provider instance (preventing duplicate slow CLI spawns).
pub(super) struct InstanceProbeSlot {
    active_foreground: usize,
    preempt_tx: watch::Sender<u64>,
}

/// Lightweight per-`instanceId` coordinator: foreground session opens acquire a RAII guard that
/// cancels in-flight background probes and suppresses new ones until foreground startup settles.
#[derive(Default)]
pub(super) struct ProbePreemptionCoordinator {
    pub(super) slots: StdMutex<HashMap<String, InstanceProbeSlot>>,
}

/// RAII lease held across a foreground session open or authentication flow.
pub(super) struct ForegroundStartupGuard {
    coordinator: Arc<ProbePreemptionCoordinator>,
    instance_id: String,
}

impl Drop for ForegroundStartupGuard {
    /// Decrements the active foreground counter and removes the instance slot when fully idle.
    fn drop(&mut self) {
        let mut slots = self.coordinator.slots.lock().expect("lock poisoned");
        if let Some(slot) = slots.get_mut(&self.instance_id) {
            slot.active_foreground = slot.active_foreground.saturating_sub(1);
        }
        ProbePreemptionCoordinator::remove_slot_if_idle(&mut slots, &self.instance_id);
    }
}

/// Subscription handle held by one background probe so it aborts immediately on foreground preemption
/// and releases its slot symmetrically on drop when no foreground or sibling probe remains.
pub(super) struct BackgroundProbeTicket {
    coordinator: Arc<ProbePreemptionCoordinator>,
    instance_id: String,
    rx: Option<watch::Receiver<u64>>,
}

impl BackgroundProbeTicket {
    /// Resolves immediately when a foreground startup preempts this background probe.
    pub(super) async fn preempted(&mut self) {
        if let Some(rx) = self.rx.as_mut() {
            let _ = rx.changed().await;
        }
    }
}

impl Drop for BackgroundProbeTicket {
    /// Releases the watch receiver under the coordinator lock and removes the slot when idle.
    fn drop(&mut self) {
        let mut slots = self.coordinator.slots.lock().expect("lock poisoned");
        // Drop `rx` before checking `receiver_count()` so this ticket is no longer counted.
        drop(self.rx.take());
        ProbePreemptionCoordinator::remove_slot_if_idle(&mut slots, &self.instance_id);
    }
}

impl ProbePreemptionCoordinator {
    /// Removes `instance_id` from `slots` once no foreground guards or background probe tickets remain.
    fn remove_slot_if_idle(slots: &mut HashMap<String, InstanceProbeSlot>, instance_id: &str) {
        let is_idle = slots.get(instance_id).is_some_and(|slot| {
            slot.active_foreground == 0 && slot.preempt_tx.receiver_count() == 0
        });
        if is_idle {
            slots.remove(instance_id);
        }
    }

    /// Marks a foreground startup active for `instance_id` and immediately signals any in-flight
    /// background probe on the same instance to yield.
    pub(super) fn begin_foreground(self: &Arc<Self>, instance_id: &str) -> ForegroundStartupGuard {
        let key = instance_id.trim().to_string();
        {
            let mut slots = self.slots.lock().expect("lock poisoned");
            let slot = slots.entry(key.clone()).or_insert_with(|| {
                let (tx, _) = watch::channel(0u64);
                InstanceProbeSlot {
                    active_foreground: 0,
                    preempt_tx: tx,
                }
            });
            slot.active_foreground += 1;
            let next_gen = slot.preempt_tx.borrow().wrapping_add(1);
            let _ = slot.preempt_tx.send(next_gen);
        }
        ForegroundStartupGuard {
            coordinator: Arc::clone(self),
            instance_id: key,
        }
    }

    /// Attempts to register a background probe for `instance_id`; returns `None` if suppressed
    /// because a foreground startup is already in flight for the same instance.
    pub(super) fn try_begin_background_probe(
        self: &Arc<Self>,
        instance_id: &str,
    ) -> Option<BackgroundProbeTicket> {
        let key = instance_id.trim().to_string();
        let mut slots = self.slots.lock().expect("lock poisoned");
        if slots
            .get(&key)
            .is_some_and(|slot| slot.active_foreground > 0)
        {
            return None;
        }
        let slot = slots.entry(key.clone()).or_insert_with(|| {
            let (tx, _) = watch::channel(0u64);
            InstanceProbeSlot {
                active_foreground: 0,
                preempt_tx: tx,
            }
        });
        let mut rx = slot.preempt_tx.subscribe();
        rx.borrow_and_update();
        Some(BackgroundProbeTicket {
            coordinator: Arc::clone(self),
            instance_id: key,
            rx: Some(rx),
        })
    }
}

impl super::AgentRuntime {
    /// Resolves `(adapter, launch, fell_back)` for stateless auxiliary text generation from an
    /// explicit instance ID, the workspace default instance, or the first enabled instance.
    pub(crate) async fn resolve_text_generation_provider(
        &self,
        workspace_id: uuid::Uuid,
        requested_instance_id: Option<&str>,
    ) -> Result<(Arc<dyn ProviderAdapter>, ResolvedProviderLaunch, bool), RuntimeError> {
        let explicit = requested_instance_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned);
        let candidate_id = if let Some(id) = explicit.clone() {
            Some(id)
        } else {
            self.inner
                .store
                .read(move |store| Ok(store.workspace(workspace_id)?.default_instance_id))
                .await?
        };
        let resolver = &self.inner.instance_resolver;
        let resolved = candidate_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .and_then(|id| match resolver.resolve_instance(id) {
                Ok(inst) if inst.enabled => Some(inst),
                _ => None,
            });
        let (target, fell_back) = match resolved {
            Some(inst) => (inst, false),
            None => {
                let descriptors = resolver.list_descriptors();
                let picked_id = descriptors
                    .iter()
                    .find(|d| d.enabled)
                    .map(|d| d.instance_id.clone())
                    .ok_or_else(|| {
                        RuntimeError::Core(RuntimeCoreError::ProviderInstanceNotFound(
                            "No enabled provider instance configured".into(),
                        ))
                    })?;
                (resolver.resolve_instance(&picked_id)?, explicit.is_some())
            }
        };
        let adapter = self
            .inner
            .providers
            .get(target.runtime_launch.spec.provider.as_str())
            .cloned()
            .ok_or_else(|| {
                RuntimeError::Core(RuntimeCoreError::UnknownProvider(
                    target.runtime_launch.spec.provider.clone(),
                ))
            })?;
        Ok((adapter, target.runtime_launch, fell_back))
    }
}
