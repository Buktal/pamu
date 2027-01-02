//! Per-thread ephemeral Bearer token registry for internal loopback Listener A.
//! Stores strictly SHA-256 token digests (zero plaintext retention), enforces a 24-hour idle TTL
//! computed as `max(wall_elapsed, monotonic_elapsed)` to defeat wall-clock rollback and host sleep
//! bypasses, bounds registry capacity, and maps valid tokens to their `McpInvocationScope`.

use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::mcp::McpInvocationScope;
use pamu_provider_api::PermissionMode;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::mcp_host::auth_policy::{
    CredentialVerifier, INTERNAL_MCP_TOKEN_PREFIX, constant_time_digest_eq,
    credential_id_for_token, generate_internal_thread_token, hash_token,
};

/// Idle TTL applied to every per-thread internal Bearer token (24 hours).
pub const INTERNAL_TOKEN_IDLE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Hard upper bound on concurrently retained per-thread internal Bearer token digests.
pub const MAX_INTERNAL_MCP_TOKENS: usize = 512;

/// Injectable dual-clock seam supplying both monotonic `Instant` and wall-clock epoch milliseconds.
pub trait InternalTokenClock: Send + Sync {
    /// Returns the current monotonic instant.
    fn now_mono(&self) -> Instant;

    /// Returns the current Unix epoch wall-clock milliseconds.
    fn now_wall_ms(&self) -> i64;
}

/// Production dual clock backed by `std::time::Instant` and `std::time::SystemTime`.
#[derive(Default)]
pub struct SystemInternalTokenClock;

impl InternalTokenClock for SystemInternalTokenClock {
    /// Reads the OS monotonic clock.
    fn now_mono(&self) -> Instant {
        Instant::now()
    }

    /// Reads the OS wall clock as Unix epoch milliseconds.
    fn now_wall_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
    }
}

/// Stored metadata for one active per-thread internal Bearer token (SHA-256 digest only).
#[derive(Clone)]
struct InternalTokenRecord {
    token_hash: [u8; 32],
    scope: McpInvocationScope,
    thread_id: Uuid,
    last_active_mono: Instant,
    last_active_wall_ms: i64,
}

impl InternalTokenRecord {
    /// Computes idle duration as `max(monotonic_elapsed, wall_elapsed)` so neither wall-clock
    /// rollback nor suspend-paused monotonic clocks can extend token lifetime past `idle_ttl`.
    fn effective_idle(&self, now_mono: Instant, now_wall_ms: i64) -> Duration {
        let mono_elapsed = now_mono.saturating_duration_since(self.last_active_mono);
        let wall_delta_ms = now_wall_ms.saturating_sub(self.last_active_wall_ms).max(0) as u64;
        let wall_elapsed = Duration::from_millis(wall_delta_ms);
        mono_elapsed.max(wall_elapsed)
    }

    /// Returns true once `effective_idle` has reached or exceeded `idle_ttl`.
    fn is_expired(&self, now_mono: Instant, now_wall_ms: i64, idle_ttl: Duration) -> bool {
        self.effective_idle(now_mono, now_wall_ms) >= idle_ttl
    }
}

/// Synchronized state inside [`InternalTokenRegistry`].
#[derive(Default)]
struct RegistryState {
    by_credential: HashMap<String, InternalTokenRecord>,
    by_thread: HashMap<Uuid, String>,
}

/// Outcome of issuing a fresh per-thread internal Bearer token.
pub struct IssuedInternalToken {
    /// Transient plaintext Bearer token returned once for injection into the child provider session.
    pub token: Zeroizing<String>,
    /// Opaque credential identifier bound inside `SessionAuthGuard`.
    pub credential_id: String,
    /// Any previously issued or capacity-evicted credential IDs that must be revoked on `SessionAuthGuard`.
    pub evicted_credentials: Vec<String>,
}

/// SHA-256-only per-thread Bearer token verifier and lifecycle registry for internal Listener A.
pub struct InternalTokenRegistry {
    state: RwLock<RegistryState>,
    clock: Arc<dyn InternalTokenClock>,
    idle_ttl: Duration,
    max_tokens: usize,
}

impl InternalTokenRegistry {
    /// Creates a registry with production 24-hour idle TTL, `MAX_INTERNAL_MCP_TOKENS` cap, and system clock.
    pub fn new() -> Self {
        Self::with_config(
            Arc::new(SystemInternalTokenClock),
            INTERNAL_TOKEN_IDLE_TTL,
            MAX_INTERNAL_MCP_TOKENS,
        )
    }

    /// Creates a registry with an explicit clock, idle TTL, and capacity bound (for black-box testing).
    pub fn with_config(
        clock: Arc<dyn InternalTokenClock>,
        idle_ttl: Duration,
        max_tokens: usize,
    ) -> Self {
        Self {
            state: RwLock::new(RegistryState::default()),
            clock,
            idle_ttl,
            max_tokens: max_tokens.max(1),
        }
    }

    /// Returns the configured idle TTL for per-thread internal tokens (24 hours in production).
    pub const fn idle_ttl(&self) -> Duration {
        self.idle_ttl
    }

    /// Returns the number of currently registered internal token digests.
    pub fn active_token_count(&self) -> usize {
        self.state
            .read()
            .expect("lock poisoned")
            .by_credential
            .len()
    }

    /// Issues a fresh 32-byte random Bearer token bound to `scope`, storing strictly its SHA-256 digest.
    /// Replaces any prior token for the same thread and enforces `max_tokens` by pruning expired
    /// entries first and evicting the oldest-idle token if still full.
    pub fn issue_for_scope(&self, scope: McpInvocationScope) -> IssuedInternalToken {
        let thread_id = scope
            .caller_thread_id()
            .expect("internal token scope must carry a caller thread_id");
        let token = generate_internal_thread_token();
        let credential_id = credential_id_for_token(&token);
        let token_hash = hash_token(&token);
        let now_mono = self.clock.now_mono();
        let now_wall_ms = self.clock.now_wall_ms();

        let mut evicted_credentials = Vec::new();
        let mut guard = self.state.write().expect("lock poisoned");

        // Replace any existing token held by this thread.
        if let Some(prev_cred) = guard.by_thread.remove(&thread_id) {
            guard.by_credential.remove(&prev_cred);
            evicted_credentials.push(prev_cred);
        }

        // Prune expired tokens before checking capacity.
        evicted_credentials.extend(prune_expired_locked(
            &mut guard,
            now_mono,
            now_wall_ms,
            self.idle_ttl,
        ));

        // Evict oldest-idle tokens if still at capacity.
        while guard.by_credential.len() >= self.max_tokens {
            let oldest_cred = guard
                .by_credential
                .iter()
                .max_by_key(|(_, rec)| rec.effective_idle(now_mono, now_wall_ms))
                .map(|(cred, _)| cred.clone());
            let Some(victim_cred) = oldest_cred else {
                break;
            };
            if let Some(removed) = guard.by_credential.remove(&victim_cred) {
                if guard.by_thread.get(&removed.thread_id) == Some(&victim_cred) {
                    guard.by_thread.remove(&removed.thread_id);
                }
                evicted_credentials.push(victim_cred);
            }
        }

        guard.by_thread.insert(thread_id, credential_id.clone());
        guard.by_credential.insert(
            credential_id.clone(),
            InternalTokenRecord {
                token_hash,
                scope,
                thread_id,
                last_active_mono: now_mono,
                last_active_wall_ms: now_wall_ms,
            },
        );

        IssuedInternalToken {
            token,
            credential_id,
            evicted_credentials,
        }
    }

    /// Returns whether `thread_id` currently holds a non-expired internal token with `ceiling`.
    pub fn has_active_token(&self, thread_id: Uuid, ceiling: PermissionMode) -> bool {
        let now_mono = self.clock.now_mono();
        let now_wall_ms = self.clock.now_wall_ms();
        let guard = self.state.read().expect("lock poisoned");
        let Some(cred_id) = guard.by_thread.get(&thread_id) else {
            return false;
        };
        let Some(record) = guard.by_credential.get(cred_id) else {
            return false;
        };
        !record.is_expired(now_mono, now_wall_ms, self.idle_ttl)
            && record.scope.scope_ceiling() == ceiling
    }

    /// Revokes the active token for `thread_id`, returning its `credential_id` for session close.
    pub fn revoke_thread(&self, thread_id: Uuid) -> Option<String> {
        let mut guard = self.state.write().expect("lock poisoned");
        let cred_id = guard.by_thread.remove(&thread_id)?;
        guard.by_credential.remove(&cred_id);
        Some(cred_id)
    }

    /// Revokes all active internal tokens, returning every `credential_id` for session close.
    pub fn revoke_all(&self) -> Vec<String> {
        let mut guard = self.state.write().expect("lock poisoned");
        guard.by_thread.clear();
        guard.by_credential.drain().map(|(cred, _)| cred).collect()
    }

    /// Removes all expired tokens and returns their `credential_id`s so sessions are closed.
    pub fn prune_expired(&self) -> Vec<String> {
        let now_mono = self.clock.now_mono();
        let now_wall_ms = self.clock.now_wall_ms();
        let mut guard = self.state.write().expect("lock poisoned");
        prune_expired_locked(&mut guard, now_mono, now_wall_ms, self.idle_ttl)
    }
}

impl Default for InternalTokenRegistry {
    /// Creates a registry with production 24-hour idle TTL and system dual clock.
    fn default() -> Self {
        Self::new()
    }
}

impl CredentialVerifier for InternalTokenRegistry {
    /// Authenticates an internal `pamu_int_*` Bearer token in constant time against stored SHA-256
    /// digests, enforces `max(wall, monotonic)` 24-hour idle TTL, and refreshes activity on success.
    fn verify(&self, bearer_token: Option<&str>) -> Option<String> {
        let presented = bearer_token?;
        if !presented.starts_with(INTERNAL_MCP_TOKEN_PREFIX) {
            return None;
        }
        let presented_hash = hash_token(presented);
        let now_mono = self.clock.now_mono();
        let now_wall_ms = self.clock.now_wall_ms();

        let mut guard = self.state.write().expect("lock poisoned");
        let mut matched_cred: Option<String> = None;
        for (cred_id, rec) in &guard.by_credential {
            if constant_time_digest_eq(&presented_hash, &rec.token_hash) {
                matched_cred = Some(cred_id.clone());
            }
        }
        let cred_id = matched_cred?;
        let expired = guard
            .by_credential
            .get(&cred_id)
            .is_none_or(|rec| rec.is_expired(now_mono, now_wall_ms, self.idle_ttl));
        if expired {
            if let Some(removed) = guard.by_credential.remove(&cred_id)
                && guard.by_thread.get(&removed.thread_id) == Some(&cred_id)
            {
                guard.by_thread.remove(&removed.thread_id);
            }
            return None;
        }
        if let Some(rec) = guard.by_credential.get_mut(&cred_id) {
            rec.last_active_mono = now_mono;
            rec.last_active_wall_ms = now_wall_ms;
        }
        Some(cred_id)
    }

    /// Resolves the `McpInvocationScope` bound to `credential_id` for HTTP request extension injection.
    fn resolve_invocation_scope(&self, credential_id: &str) -> Option<McpInvocationScope> {
        self.state
            .read()
            .expect("lock poisoned")
            .by_credential
            .get(credential_id)
            .map(|rec| rec.scope.clone())
    }
}

/// Removes all expired records from `state` and returns their revoked `credential_id`s.
fn prune_expired_locked(
    state: &mut RegistryState,
    now_mono: Instant,
    now_wall_ms: i64,
    idle_ttl: Duration,
) -> Vec<String> {
    let expired: Vec<String> = state
        .by_credential
        .iter()
        .filter(|(_, rec)| rec.is_expired(now_mono, now_wall_ms, idle_ttl))
        .map(|(cred, _)| cred.clone())
        .collect();
    for cred in &expired {
        if let Some(removed) = state.by_credential.remove(cred)
            && state.by_thread.get(&removed.thread_id) == Some(cred)
        {
            state.by_thread.remove(&removed.thread_id);
        }
    }
    expired
}
