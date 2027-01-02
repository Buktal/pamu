//! Stateful session bounding and immediate-revocation guard (`SessionAuthGuard`) wrapping
//! `rmcp::StreamableHttpService`. Enforces `Mcp-Session-Id -> credential_id` binding (`403`),
//! `MAX_LOCAL_MCP_HTTP_SESSIONS = 64` + 30 min idle eviction (`503` when all active), bounded
//! concurrency (`Semaphore(64)`), `4 MiB` POST body cap with timeout, and per-credential
//! stateless `2026-07-28` cancellation tracking.

use std::{
    any::Any,
    collections::HashMap,
    convert::Infallible,
    future::Future,
    num::NonZeroUsize,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    task::{Context, Poll},
    time::{Duration, Instant},
};

use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body::Body;
use http_body_util::Full;
use lru::LruCache;
use pamu_agent_runtime::host_contracts::MAX_LOCAL_MCP_HTTP_SESSIONS;
use rmcp::transport::streamable_http_server::{
    StreamableHttpService,
    session::{SessionId, SessionManager, local::LocalSessionManager},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::mcp_host::{
    auth_policy::{
        CredentialVerifier, GuardResponse, HEADER_SESSION_ID, HostAllowlistPolicy,
        extract_bearer_token, extract_singleton_session_id, service_unavailable_response,
        text_response, unauthorized_response, validate_host_header, validate_origin_rejected,
    },
    body_stream::{is_initialize_body, read_bounded_body, wrap_response_body},
    http_external::{EXTERNAL_MCP_PATH, MAX_EXTERNAL_HTTP_CONCURRENCY},
};

/// Idle duration after which an inactive stateful MCP HTTP session is evicted (30 minutes).
pub const LOCAL_MCP_SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Hard upper bound on inbound POST request body size for the external MCP HTTP listener (4 MiB).
pub const MAX_EXTERNAL_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

/// Maximum duration allowed to stream an inbound HTTP POST request body.
pub const HTTP_BODY_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// Bounded LRU capacity tracking recently revoked session owners so cross-token reuse yields `403`.
const RETIRED_SESSION_OWNER_CAPACITY: usize = 256;

/// Configuration knobs for [`SessionAuthGuard`] with production security defaults.
#[derive(Clone, Debug)]
pub struct SessionAuthGuardConfig {
    pub max_sessions: usize,
    pub idle_timeout: Duration,
    pub max_request_body_bytes: usize,
    pub body_read_timeout: Duration,
    pub host_policy: HostAllowlistPolicy,
    pub max_concurrency: usize,
}

impl SessionAuthGuardConfig {
    /// Returns the production security defaults bound to `host_policy`.
    pub fn for_host_policy(host_policy: HostAllowlistPolicy) -> Self {
        Self {
            max_sessions: MAX_LOCAL_MCP_HTTP_SESSIONS,
            idle_timeout: LOCAL_MCP_SESSION_IDLE_TIMEOUT,
            max_request_body_bytes: MAX_EXTERNAL_HTTP_BODY_BYTES,
            body_read_timeout: HTTP_BODY_READ_TIMEOUT,
            host_policy,
            max_concurrency: MAX_EXTERNAL_HTTP_CONCURRENCY,
        }
    }
}

/// Distinguishes active POST requests from passive GET SSE notification streams inside a session.
#[derive(Clone, Copy)]
enum SessionActivityKind {
    Post,
    GetStream,
}

/// Bookkeeping for one active stateful MCP HTTP session inside [`GuardState`].
struct TrackedSession {
    credential_id: String,
    last_activity: Instant,
    active_posts: usize,
    active_get_streams: usize,
    cancel: CancellationToken,
}

/// Internal synchronized state tracking stateful sessions, retired owners, and stateless calls.
struct GuardState {
    sessions: HashMap<SessionId, TrackedSession>,
    pending_creations: usize,
    retired_owners: LruCache<SessionId, String>,
    stateless_inflight: HashMap<String, Vec<(u64, CancellationToken)>>,
    next_stateless_id: u64,
}

impl Default for GuardState {
    /// Initializes empty tracking maps with bounded retired-session owner history.
    fn default() -> Self {
        let cap = NonZeroUsize::new(RETIRED_SESSION_OWNER_CAPACITY)
            .expect("retired owner LRU capacity must be non-zero");
        Self {
            sessions: HashMap::new(),
            pending_creations: 0,
            retired_owners: LruCache::new(cap),
            stateless_inflight: HashMap::new(),
            next_stateless_id: 1,
        }
    }
}

/// RAII guard decrementing `active_posts` or `active_get_streams` when a session stream ends.
struct SessionActivityGuard {
    state: Arc<StdMutex<GuardState>>,
    session_id: SessionId,
    kind: SessionActivityKind,
}

impl Drop for SessionActivityGuard {
    /// Marks one stream on `session_id` finished and updates `last_activity` for completed POSTs.
    fn drop(&mut self) {
        let mut guard = self.state.lock().expect("lock poisoned");
        if let Some(session) = guard.sessions.get_mut(&self.session_id) {
            match self.kind {
                SessionActivityKind::Post => {
                    session.active_posts = session.active_posts.saturating_sub(1);
                    session.last_activity = Instant::now();
                }
                SessionActivityKind::GetStream => {
                    session.active_get_streams = session.active_get_streams.saturating_sub(1);
                }
            }
        }
    }
}

/// RAII guard releasing a reserved `pending_creations` slot if `initialize` fails or cancels.
struct PendingCreationGuard {
    state: Arc<StdMutex<GuardState>>,
    armed: bool,
}

impl PendingCreationGuard {
    /// Disarms the guard once the newly created session has been recorded in `sessions`.
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingCreationGuard {
    /// Decrements `pending_creations` when an in-flight `initialize` exits without inserting a session.
    fn drop(&mut self) {
        if self.armed {
            let mut guard = self.state.lock().expect("lock poisoned");
            guard.pending_creations = guard.pending_creations.saturating_sub(1);
        }
    }
}

/// RAII guard unregistering an in-flight stateless `CancellationToken` when its call finishes.
struct StatelessInflightGuard {
    state: Arc<StdMutex<GuardState>>,
    credential_id: String,
    token_id: u64,
}

impl Drop for StatelessInflightGuard {
    /// Removes the finished stateless request token from `stateless_inflight`.
    fn drop(&mut self) {
        let mut guard = self.state.lock().expect("lock poisoned");
        if let Some(entries) = guard.stateless_inflight.get_mut(&self.credential_id) {
            entries.retain(|(id, _)| *id != self.token_id);
            if entries.is_empty() {
                guard.stateless_inflight.remove(&self.credential_id);
            }
        }
    }
}

/// Security, authentication, session-bounding, and immediate-revocation wrapper around
/// `rmcp::StreamableHttpService`.
pub struct SessionAuthGuard<S> {
    inner: StreamableHttpService<S, LocalSessionManager>,
    session_manager: Arc<LocalSessionManager>,
    verifier: Arc<dyn CredentialVerifier>,
    state: Arc<StdMutex<GuardState>>,
    config: SessionAuthGuardConfig,
    concurrency: Arc<Semaphore>,
    shutdown: CancellationToken,
}

impl<S> Clone for SessionAuthGuard<S> {
    /// Clones cheap `Arc` handles to share one guard across concurrent HTTP connections.
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
            session_manager: Arc::clone(&self.session_manager),
            verifier: Arc::clone(&self.verifier),
            state: Arc::clone(&self.state),
            config: self.config.clone(),
            concurrency: Arc::clone(&self.concurrency),
            shutdown: self.shutdown.clone(),
        }
    }
}

impl<S> SessionAuthGuard<S>
where
    S: rmcp::ServerHandler + Send + 'static,
{
    /// Creates a new `SessionAuthGuard` around `inner` and its shared `session_manager`.
    pub fn new(
        inner: StreamableHttpService<S, LocalSessionManager>,
        session_manager: Arc<LocalSessionManager>,
        verifier: Arc<dyn CredentialVerifier>,
        config: SessionAuthGuardConfig,
        shutdown: CancellationToken,
    ) -> Self {
        let concurrency = Arc::new(Semaphore::new(config.max_concurrency.max(1)));
        Self {
            inner,
            session_manager,
            verifier,
            state: Arc::new(StdMutex::new(GuardState::default())),
            config,
            concurrency,
            shutdown,
        }
    }

    /// Returns the count of currently tracked stateful sessions.
    pub fn active_session_count(&self) -> usize {
        self.state.lock().expect("lock poisoned").sessions.len()
    }

    /// Returns the configured idle session eviction timeout.
    pub const fn idle_timeout(&self) -> Duration {
        self.config.idle_timeout
    }

    /// Synchronously revokes all stateful sessions and cancels all in-flight stateless calls
    /// bound to `credential_id`, spawning background worker cleanup for closed sessions.
    pub fn revoke_credential_sync(&self, credential_id: &str) -> Vec<SessionId> {
        let revoked_ids = self.drain_credential_locked(credential_id);
        self.spawn_close_sessions(revoked_ids.clone());
        revoked_ids
    }

    /// Synchronously revokes every tracked stateful session and cancels every stateless call,
    /// spawning background worker cleanup for closed sessions.
    pub fn revoke_all_sync(&self) -> Vec<SessionId> {
        let revoked_ids = self.drain_all_locked();
        self.spawn_close_sessions(revoked_ids.clone());
        revoked_ids
    }

    /// Revokes `credential_id` immediately and awaits `LocalSessionManager::close_session` directly.
    pub async fn revoke_credential(&self, credential_id: &str) {
        let ids = self.drain_credential_locked(credential_id);
        for id in ids {
            let _ = self.session_manager.close_session(&id).await;
        }
    }

    /// Revokes all credentials immediately and awaits `LocalSessionManager::close_session` directly.
    pub async fn revoke_all(&self) {
        let ids = self.drain_all_locked();
        for id in ids {
            let _ = self.session_manager.close_session(&id).await;
        }
    }

    /// Removes and cancels all sessions/stateless calls owned by `credential_id` under lock.
    fn drain_credential_locked(&self, credential_id: &str) -> Vec<SessionId> {
        let mut guard = self.state.lock().expect("lock poisoned");
        let matching: Vec<SessionId> = guard
            .sessions
            .iter()
            .filter(|(_, session)| session.credential_id == credential_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &matching {
            if let Some(session) = guard.sessions.remove(id) {
                guard.retired_owners.put(id.clone(), session.credential_id);
                session.cancel.cancel();
            }
        }
        if let Some(stateless) = guard.stateless_inflight.remove(credential_id) {
            for (_, ct) in stateless {
                ct.cancel();
            }
        }
        matching
    }

    /// Removes and cancels every tracked stateful session and stateless call under lock.
    fn drain_all_locked(&self) -> Vec<SessionId> {
        let mut guard = self.state.lock().expect("lock poisoned");
        let drained: Vec<(SessionId, TrackedSession)> = guard.sessions.drain().collect();
        let mut ids = Vec::with_capacity(drained.len());
        for (id, session) in drained {
            guard.retired_owners.put(id.clone(), session.credential_id);
            session.cancel.cancel();
            ids.push(id);
        }
        for (_, tokens) in guard.stateless_inflight.drain() {
            for (_, ct) in tokens {
                ct.cancel();
            }
        }
        ids
    }

    /// Evicts and closes all idle stateful sessions exceeding `config.idle_timeout`.
    pub async fn sweep_idle_sessions(&self) -> usize {
        let expired = self.remove_expired_idle_sessions(Instant::now());
        let count = expired.len();
        for id in expired {
            let _ = self.session_manager.close_session(&id).await;
        }
        count
    }

    /// Handles one inbound HTTP request through all security, auth, bounds, and session gates.
    pub async fn handle<B>(&self, request: Request<B>) -> GuardResponse
    where
        B: Body + Send + 'static,
        B::Error: std::fmt::Display,
        B::Data: Send + 'static,
    {
        let (credential_id, session_id) = match self.check_preflight(&request) {
            Ok(info) => info,
            Err(response) => return response,
        };
        let Ok(permit) = Arc::clone(&self.concurrency).try_acquire_owned() else {
            return service_unavailable_response("Too many concurrent MCP HTTP requests");
        };
        let method = request.method().clone();
        let (parts, body) = request.into_parts();
        let buffered_body = if method == Method::POST {
            match read_bounded_body(
                body,
                &parts.headers,
                self.config.max_request_body_bytes,
                self.config.body_read_timeout,
            )
            .await
            {
                Ok(bytes) => bytes,
                Err(response) => return response,
            }
        } else {
            Bytes::new()
        };
        let is_initialize = method == Method::POST && is_initialize_body(&buffered_body);
        let mut rebuilt = Request::from_parts(parts, Full::new(buffered_body));
        if let Some(scope) = self.verifier.resolve_invocation_scope(&credential_id) {
            rebuilt.extensions_mut().insert(scope);
        }

        if let Some(session_id) = session_id {
            return self
                .handle_existing_session(rebuilt, method, session_id, permit)
                .await;
        }
        if is_initialize {
            return self
                .handle_initialize_session(rebuilt, credential_id, permit)
                .await;
        }
        self.handle_stateless_request(rebuilt, method, credential_id, permit)
            .await
    }

    /// Validates route path, Origin rejection, Bearer auth, Host allowlist, shutdown, and session binding.
    fn check_preflight<B>(
        &self,
        request: &Request<B>,
    ) -> Result<(String, Option<SessionId>), GuardResponse> {
        if request.uri().path() != EXTERNAL_MCP_PATH {
            return Err(text_response(StatusCode::NOT_FOUND, "Not Found"));
        }
        validate_origin_rejected(request.headers())?;
        let bearer = extract_bearer_token(request.headers())?;
        let credential_id = match self.config.host_policy {
            HostAllowlistPolicy::Loopback { .. } => {
                validate_host_header(self.config.host_policy, request.headers(), request.uri())?;
                self.verifier
                    .verify(bearer)
                    .ok_or_else(unauthorized_response)?
            }
            HostAllowlistPolicy::Lan { .. } => {
                // Strong-auth LAN mode enforces high-entropy Bearer auth before permitting
                // CGNAT and restricted LAN hostnames.
                let cred_id = self
                    .verifier
                    .verify(bearer)
                    .ok_or_else(unauthorized_response)?;
                validate_host_header(self.config.host_policy, request.headers(), request.uri())?;
                cred_id
            }
        };
        if self.shutdown.is_cancelled() {
            return Err(service_unavailable_response(
                "Local MCP HTTP server is shutting down",
            ));
        }
        let session_id = extract_singleton_session_id(request.headers())?;
        if let Some(ref sid) = session_id {
            self.verify_session_ownership(sid, &credential_id)?;
        }
        Ok((credential_id, session_id))
    }

    /// Rejects cross-token `Mcp-Session-Id` reuse with `403 Forbidden`.
    fn verify_session_ownership(
        &self,
        session_id: &SessionId,
        credential_id: &str,
    ) -> Result<(), GuardResponse> {
        let mut guard = self.state.lock().expect("lock poisoned");
        if let Some(session) = guard.sessions.get(session_id) {
            if session.credential_id != credential_id {
                return Err(text_response(
                    StatusCode::FORBIDDEN,
                    "Forbidden: Mcp-Session-Id is bound to a different credential",
                ));
            }
            return Ok(());
        }
        if let Some(owner) = guard.retired_owners.get(session_id)
            && owner != credential_id
        {
            return Err(text_response(
                StatusCode::FORBIDDEN,
                "Forbidden: Mcp-Session-Id was bound to a different credential",
            ));
        }
        Ok(())
    }

    /// Handles a `GET`, `POST`, or `DELETE` request targeting an existing `Mcp-Session-Id`.
    async fn handle_existing_session(
        &self,
        request: Request<Full<Bytes>>,
        method: Method,
        session_id: SessionId,
        permit: OwnedSemaphorePermit,
    ) -> GuardResponse {
        if method == Method::DELETE {
            let response = self.inner.handle(request).await;
            if response.status().is_success() {
                let mut guard = self.state.lock().expect("lock poisoned");
                if let Some(session) = guard.sessions.remove(&session_id) {
                    session.cancel.cancel();
                }
            }
            return response;
        }
        let kind = if method == Method::POST {
            SessionActivityKind::Post
        } else {
            SessionActivityKind::GetStream
        };
        let tracked = {
            let mut guard = self.state.lock().expect("lock poisoned");
            guard.sessions.get_mut(&session_id).map(|session| {
                match kind {
                    SessionActivityKind::Post => {
                        session.active_posts += 1;
                        session.last_activity = Instant::now();
                    }
                    SessionActivityKind::GetStream => {
                        session.active_get_streams += 1;
                    }
                }
                session.cancel.clone()
            })
        };
        let Some(session_ct) = tracked else {
            return self.inner.handle(request).await;
        };
        let activity_guard = SessionActivityGuard {
            state: Arc::clone(&self.state),
            session_id,
            kind,
        };
        let response = tokio::select! {
            biased;
            _ = session_ct.cancelled() => return unauthorized_response(),
            resp = self.inner.handle(request) => resp,
        };
        if session_ct.is_cancelled() {
            return unauthorized_response();
        }
        let mut guards: Vec<Box<dyn Any + Send + Sync>> = vec![Box::new(activity_guard)];
        if method == Method::POST {
            guards.push(Box::new(permit));
        }
        wrap_response_body(response, session_ct, guards)
    }

    /// Admits a new stateful session under `max_sessions` + idle eviction, returning `503` when all active.
    async fn handle_initialize_session(
        &self,
        request: Request<Full<Bytes>>,
        credential_id: String,
        permit: OwnedSemaphorePermit,
    ) -> GuardResponse {
        let mut slot_guard = match self.reserve_session_slot().await {
            Ok(guard) => guard,
            Err(response) => return response,
        };
        let (init_ct, inflight_guard) = self.register_stateless_inflight(&credential_id);
        let response = tokio::select! {
            biased;
            _ = init_ct.cancelled() => return unauthorized_response(),
            resp = self.inner.handle(request) => resp,
        };
        let new_session_id = response
            .headers()
            .get(HEADER_SESSION_ID)
            .and_then(|val| val.to_str().ok())
            .map(|raw| Arc::<str>::from(raw.to_owned()));
        let Some(session_id) = new_session_id else {
            drop(inflight_guard);
            return response;
        };

        let session_ct = self.shutdown.child_token();
        let revoked_mid_init = {
            let mut guard = self.state.lock().expect("lock poisoned");
            if init_ct.is_cancelled() || self.shutdown.is_cancelled() {
                true
            } else {
                guard.pending_creations = guard.pending_creations.saturating_sub(1);
                slot_guard.disarm();
                guard.sessions.insert(
                    session_id.clone(),
                    TrackedSession {
                        credential_id,
                        last_activity: Instant::now(),
                        active_posts: 1,
                        active_get_streams: 0,
                        cancel: session_ct.clone(),
                    },
                );
                false
            }
        };
        drop(inflight_guard);
        if revoked_mid_init {
            let _ = self.session_manager.close_session(&session_id).await;
            return unauthorized_response();
        }
        let activity_guard = SessionActivityGuard {
            state: Arc::clone(&self.state),
            session_id,
            kind: SessionActivityKind::Post,
        };
        wrap_response_body(
            response,
            session_ct,
            vec![Box::new(activity_guard), Box::new(permit)],
        )
    }

    /// Serves a sessionless request (e.g. stateless `2026-07-28`) tracked by per-credential cancellation token.
    async fn handle_stateless_request(
        &self,
        request: Request<Full<Bytes>>,
        method: Method,
        credential_id: String,
        permit: OwnedSemaphorePermit,
    ) -> GuardResponse {
        let (request_ct, inflight_guard) = self.register_stateless_inflight(&credential_id);
        let response = tokio::select! {
            biased;
            _ = request_ct.cancelled() => return unauthorized_response(),
            resp = self.inner.handle(request) => resp,
        };
        if request_ct.is_cancelled() {
            return unauthorized_response();
        }
        let mut guards: Vec<Box<dyn Any + Send + Sync>> = vec![Box::new(inflight_guard)];
        if method == Method::POST {
            guards.push(Box::new(permit));
        }
        wrap_response_body(response, request_ct, guards)
    }

    /// Evicts expired/oldest idle sessions and reserves a slot, returning `503` if all slots are active.
    async fn reserve_session_slot(&self) -> Result<PendingCreationGuard, GuardResponse> {
        let expired = self.remove_expired_idle_sessions(Instant::now());
        for id in expired {
            let _ = self.session_manager.close_session(&id).await;
        }
        loop {
            let evict_id = {
                let mut guard = self.state.lock().expect("lock poisoned");
                if guard.sessions.len() + guard.pending_creations < self.config.max_sessions {
                    guard.pending_creations += 1;
                    return Ok(PendingCreationGuard {
                        state: Arc::clone(&self.state),
                        armed: true,
                    });
                }
                let oldest_idle = guard
                    .sessions
                    .iter()
                    .filter(|(_, session)| {
                        session.active_posts == 0 && session.active_get_streams == 0
                    })
                    .min_by_key(|(_, session)| session.last_activity)
                    .map(|(id, _)| id.clone());
                match oldest_idle {
                    Some(id) => {
                        if let Some(removed) = guard.sessions.remove(&id) {
                            removed.cancel.cancel();
                        }
                        Some(id)
                    }
                    None => None,
                }
            };
            match evict_id {
                Some(id) => {
                    let _ = self.session_manager.close_session(&id).await;
                }
                None => {
                    return Err(service_unavailable_response(
                        "Maximum active MCP HTTP sessions reached",
                    ));
                }
            }
        }
    }

    /// Removes idle sessions exceeding `config.idle_timeout` with zero active POSTs synchronously
    /// and cancels their tokens (allowing passive idle GET SSE streams to be evicted cleanly).
    fn remove_expired_idle_sessions(&self, now: Instant) -> Vec<SessionId> {
        let mut guard = self.state.lock().expect("lock poisoned");
        let expired: Vec<SessionId> = guard
            .sessions
            .iter()
            .filter(|(_, session)| {
                session.active_posts == 0
                    && now.saturating_duration_since(session.last_activity)
                        >= self.config.idle_timeout
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in &expired {
            if let Some(removed) = guard.sessions.remove(id) {
                removed.cancel.cancel();
            }
        }
        expired
    }

    /// Registers a per-request cancellation token under `credential_id` for immediate revocation.
    fn register_stateless_inflight(
        &self,
        credential_id: &str,
    ) -> (CancellationToken, StatelessInflightGuard) {
        let token = self.shutdown.child_token();
        let token_id = {
            let mut guard = self.state.lock().expect("lock poisoned");
            let id = guard.next_stateless_id;
            guard.next_stateless_id = guard.next_stateless_id.wrapping_add(1);
            guard
                .stateless_inflight
                .entry(credential_id.to_string())
                .or_default()
                .push((id, token.clone()));
            id
        };
        let inflight_guard = StatelessInflightGuard {
            state: Arc::clone(&self.state),
            credential_id: credential_id.to_string(),
            token_id,
        };
        (token, inflight_guard)
    }

    /// Spawns asynchronous `LocalSessionManager::close_session` cleanup when inside a Tokio runtime.
    fn spawn_close_sessions(&self, session_ids: Vec<SessionId>) {
        if session_ids.is_empty() {
            return;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let manager = Arc::clone(&self.session_manager);
            handle.spawn(async move {
                for id in session_ids {
                    let _ = manager.close_session(&id).await;
                }
            });
        }
    }
}

impl<RequestBody, S> tower_service::Service<Request<RequestBody>> for SessionAuthGuard<S>
where
    RequestBody: Body + Send + 'static,
    RequestBody::Error: std::fmt::Display,
    RequestBody::Data: Send + 'static,
    S: rmcp::ServerHandler + Send + 'static,
{
    type Response = GuardResponse;
    type Error = Infallible;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    /// Always ready; concurrency backpressure returns explicit HTTP `503` inside `handle`.
    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    /// Dispatches one HTTP request through `SessionAuthGuard::handle`.
    fn call(&mut self, req: Request<RequestBody>) -> Self::Future {
        let guard = self.clone();
        Box::pin(async move { Ok(guard.handle(req).await) })
    }
}
