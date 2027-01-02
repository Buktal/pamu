//! Antigravity 4-method authentication inspection, strict Google OAuth URL validation,
//! and in-app login/cancel/timeout/logout controller backed by `ManagedChild`.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_adapter_support::stdio::SkippingLineReader;
use pamu_platform::process::{self, ManagedChild};
pub use pamu_provider_api::AntigravityAuthEvent;
use pamu_provider_api::{
    AntigravityAuthMethod, ProviderAuthStatus, ProviderConfig, ResolvedProviderLaunch,
    redaction::redact_secrets_with_values,
};
use serde_json::Value;
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until, timeout},
};

const MAX_OAUTH_CREDENTIAL_BYTES: u64 = 256 * 1024;
const MAX_LOGIN_LINE_BYTES: usize = 64 * 1024;
const LOGIN_OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

use crate::{
    discovery::locate_agy_for_launch,
    env::build_antigravity_env,
    profile::{
        ANTIGRAVITY_OAUTH_CREDENTIAL_FILES, RunTempGuard, clear_oauth_credentials,
        configured_auth_method, invalidate_model_catalog_cache, prepare_profile_dir,
        resolve_profile_dir, sweep_stale_run_temp_dirs,
    },
};

/// Checks whether a Vertex AI Application Default Credentials file is configured and present.
/// An explicit instance `GOOGLE_APPLICATION_CREDENTIALS` entry disables falling back to host ADC paths.
fn has_agent_platform_adc_credentials(launch: &ResolvedProviderLaunch) -> bool {
    if let Some(raw_path) = launch.runtime.env_value("GOOGLE_APPLICATION_CREDENTIALS") {
        let trimmed = raw_path.trim();
        return !trimmed.is_empty() && Path::new(trimmed).is_file();
    }
    if let Some(host_path) = std::env::var_os("GOOGLE_APPLICATION_CREDENTIALS") {
        let trimmed = host_path.to_string_lossy();
        if !trimmed.trim().is_empty() && Path::new(trimmed.trim()).is_file() {
            return true;
        }
    }
    if let Some(cloudsdk_dir) = std::env::var_os("CLOUDSDK_CONFIG")
        && PathBuf::from(cloudsdk_dir)
            .join("application_default_credentials.json")
            .is_file()
    {
        return true;
    }
    if let Some(appdata) = std::env::var_os("APPDATA")
        && PathBuf::from(appdata)
            .join("gcloud")
            .join("application_default_credentials.json")
            .is_file()
    {
        return true;
    }
    pamu_platform::paths::user_home_dir().is_some_and(|home| {
        home.join(".config")
            .join("gcloud")
            .join("application_default_credentials.json")
            .is_file()
    })
}

/// Default timeout budgets for in-app Antigravity OAuth login flows.
#[derive(Clone, Copy, Debug)]
pub struct AntigravityLoginTimeouts {
    pub overall: Duration,
    pub startup_hint: Duration,
    pub connectivity_hint: Duration,
}

impl Default for AntigravityLoginTimeouts {
    fn default() -> Self {
        Self {
            overall: Duration::from_secs(300),
            startup_hint: Duration::from_secs(90),
            connectivity_hint: Duration::from_secs(30),
        }
    }
}

/// Inspects pre-session authentication readiness for an Antigravity instance without spawning `agy`.
pub fn inspect_auth_status(
    launch: &ResolvedProviderLaunch,
    profile_dir: &Path,
) -> ProviderAuthStatus {
    let (auth_method, gcp_project, gcp_location) = match &launch.spec.provider_config {
        Some(ProviderConfig::Antigravity(cfg)) => (
            cfg.auth_method,
            cfg.gcp_project
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            cfg.gcp_location
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ),
        _ => (AntigravityAuthMethod::OauthPersonal, None, None),
    };
    let api_key = launch
        .runtime
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match auth_method {
        AntigravityAuthMethod::GeminiApiKey => match api_key {
            Some(_) => ProviderAuthStatus::Authenticated {
                label: Some("Gemini API Key".into()),
                account: None,
            },
            None => ProviderAuthStatus::Unauthenticated {
                detail: Some("Configure a Gemini API key".into()),
            },
        },
        AntigravityAuthMethod::AgentPlatform => {
            if api_key.is_some() {
                ProviderAuthStatus::Authenticated {
                    label: Some("Agent Platform API Key".into()),
                    account: None,
                }
            } else if let (Some(project), Some(location)) = (gcp_project, gcp_location) {
                if has_agent_platform_adc_credentials(launch) {
                    ProviderAuthStatus::Authenticated {
                        label: Some("Vertex AI / Agent Platform".into()),
                        account: Some(format!("{project} ({location})")),
                    }
                } else {
                    ProviderAuthStatus::Unknown {
                        detail: Some(
                            "GCP project and location configured; verify local ADC credentials"
                                .into(),
                        ),
                    }
                }
            } else {
                ProviderAuthStatus::Unauthenticated {
                    detail: Some("Configure an API key or GCP project and location".into()),
                }
            }
        }
        AntigravityAuthMethod::OauthBusiness => {
            let (Some(project), Some(_location)) = (gcp_project, gcp_location) else {
                return ProviderAuthStatus::Unauthenticated {
                    detail: Some("Configure a GCP project and location".into()),
                };
            };
            match read_profile_oauth_account(profile_dir) {
                Some(email) => ProviderAuthStatus::Authenticated {
                    label: Some("Gemini Enterprise".into()),
                    account: email.or_else(|| Some(project.to_string())),
                },
                None => ProviderAuthStatus::Unauthenticated {
                    detail: Some("Sign in with your Google enterprise account".into()),
                },
            }
        }
        AntigravityAuthMethod::OauthPersonal => match read_profile_oauth_account(profile_dir) {
            Some(email) => ProviderAuthStatus::Authenticated {
                label: Some("Google Account".into()),
                account: email,
            },
            None if launch.runtime.data_dir.is_some() => ProviderAuthStatus::Unauthenticated {
                detail: Some("Sign in with your Google account".into()),
            },
            None => ProviderAuthStatus::Unknown { detail: None },
        },
    }
}

/// Checks whether the isolated profile contains a valid OAuth credential file and extracts any email label.
fn read_profile_oauth_account(profile_dir: &Path) -> Option<Option<String>> {
    for filename in ANTIGRAVITY_OAUTH_CREDENTIAL_FILES {
        let path = profile_dir.join(filename);
        let Ok(bytes) =
            pamu_platform::fs_atomic::read_bounded_regular_file(&path, MAX_OAUTH_CREDENTIAL_BYTES)
        else {
            continue;
        };
        let Ok(raw) = String::from_utf8(bytes) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let has_token = value
            .get("refresh_token")
            .or_else(|| value.get("refreshToken"))
            .or_else(|| value.get("access_token"))
            .or_else(|| value.get("accessToken"))
            .or_else(|| value.get("active"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if has_token {
            let email = value
                .get("email")
                .or_else(|| value.get("active"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| s.contains('@'))
                .map(str::to_string);
            return Some(email);
        }
    }
    None
}

/// Extracts and strictly validates an allowlisted HTTPS Google OAuth URL from CLI output text.
/// Rejects non-HTTPS schemes, backslash authority confusion, userinfo phishing (`@`), and non-Google domains.
pub fn extract_and_validate_oauth_url(line: &str) -> Option<String> {
    for token in line.split_whitespace() {
        let trimmed = token.trim_matches(|ch: char| {
            matches!(
                ch,
                '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';' | '.'
            )
        });
        if trimmed.contains('\\') || trimmed.chars().any(char::is_control) {
            continue;
        }
        let Ok(parsed) = url::Url::parse(trimmed) else {
            continue;
        };
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            continue;
        }
        let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
            continue;
        };
        let allowed_host = host == "accounts.google.com"
            || host == "oauth2.googleapis.com"
            || host == "antigravity.google"
            || host.ends_with(".google.com")
            || host.ends_with(".googleapis.com");
        if allowed_host {
            return Some(parsed.into());
        }
    }
    None
}

/// Tracked in-flight login entry pairing a unique run ID with its cancellation sender.
struct ActiveLoginRun {
    run_id: uuid::Uuid,
    cancel_tx: oneshot::Sender<()>,
}

/// Removes an in-flight login entry only when it still belongs to `run_id`.
fn remove_in_flight_if_matching(
    in_flight: &Mutex<HashMap<String, ActiveLoginRun>>,
    instance_id: &str,
    run_id: uuid::Uuid,
) {
    let mut active = in_flight.lock().expect("lock poisoned");
    if active
        .get(instance_id)
        .is_some_and(|entry| entry.run_id == run_id)
    {
        active.remove(instance_id);
    }
}

/// Single-instance-locked controller managing in-app Antigravity OAuth login, cancellation, and logout.
#[derive(Clone, Default)]
pub struct AntigravityAuthController {
    in_flight: Arc<Mutex<HashMap<String, ActiveLoginRun>>>,
}

impl AntigravityAuthController {
    /// Starts an interactive OAuth login subprocess for one Antigravity instance and streams lifecycle events.
    pub fn start_login(
        &self,
        launch: ResolvedProviderLaunch,
        timeouts: AntigravityLoginTimeouts,
    ) -> Result<mpsc::Receiver<AntigravityAuthEvent>, String> {
        let method = configured_auth_method(&launch.spec);
        match method {
            AntigravityAuthMethod::OauthPersonal => {}
            AntigravityAuthMethod::OauthBusiness => {
                let has_gcp = matches!(
                    &launch.spec.provider_config,
                    Some(ProviderConfig::Antigravity(cfg))
                        if cfg.gcp_project.as_deref().is_some_and(|s| !s.trim().is_empty())
                        && cfg.gcp_location.as_deref().is_some_and(|s| !s.trim().is_empty())
                );
                if !has_gcp {
                    return Err(
                        "Enter a GCP project and location before starting enterprise Google OAuth login"
                            .into(),
                    );
                }
            }
            AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform => {
                return Err(
                    "Current auth method does not use OAuth login; configure an API key or GCP fields instead"
                        .into(),
                );
            }
        }

        let instance_id = launch.effective_instance_id().to_string();
        let executable = locate_agy_for_launch(&launch)?;
        if let Some(data_dir) = launch.runtime.data_dir.as_deref() {
            sweep_stale_run_temp_dirs(data_dir);
        }
        let profile_dir = prepare_profile_dir(&launch)?;
        let temp_guard = RunTempGuard::create(
            launch.runtime.data_dir.as_deref(),
            &format!("login-{instance_id}"),
        )?;

        let (env_remove, env_set) =
            build_antigravity_env(&launch, &profile_dir, Some(temp_guard.path()));
        let instance_path = launch
            .runtime
            .env_value_non_empty("PATH")
            .map(std::ffi::OsStr::new);
        let mut command = process::cli_command_with_path(&executable, instance_path)?;
        command
            .arg("acp")
            .arg("--gemini-dir")
            .arg(&profile_dir)
            .arg("--login")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in &env_remove {
            command.env_remove(key);
        }
        for (key, value) in &env_set {
            command.env(key, value);
        }

        let run_id = uuid::Uuid::new_v4();
        let (cancel_tx, cancel_rx) = oneshot::channel();
        {
            let mut active = self.in_flight.lock().expect("lock poisoned");
            if active.contains_key(&instance_id) {
                return Err(
                    "An Antigravity login flow is already in progress for this instance".into(),
                );
            }
            active.insert(instance_id.clone(), ActiveLoginRun { run_id, cancel_tx });
        }

        let child = match ManagedChild::spawn(command) {
            Ok(child) => child,
            Err(error) => {
                remove_in_flight_if_matching(&self.in_flight, &instance_id, run_id);
                return Err(error);
            }
        };

        let (tx, rx) = mpsc::channel(32);
        let in_flight = self.in_flight.clone();
        tokio::spawn(async move {
            run_login_task(
                instance_id.clone(),
                launch,
                profile_dir,
                child,
                cancel_rx,
                timeouts,
                tx,
            )
            .await;
            remove_in_flight_if_matching(&in_flight, &instance_id, run_id);
            temp_guard.cleanup_async().await;
        });
        Ok(rx)
    }

    /// Cancels an active login flow for `instance_id`, returning `true` if a login was in flight.
    pub fn cancel_login(&self, instance_id: &str) -> bool {
        let sender = self
            .in_flight
            .lock()
            .expect("lock poisoned")
            .remove(instance_id);
        if let Some(entry) = sender {
            let _ = entry.cancel_tx.send(());
            true
        } else {
            false
        }
    }

    /// Cancels all active Antigravity login flows (called during desktop host shutdown).
    pub fn cancel_all(&self) {
        let mut active = self.in_flight.lock().expect("lock poisoned");
        for (_, entry) in active.drain() {
            let _ = entry.cancel_tx.send(());
        }
    }

    /// Logs out an Antigravity instance by cancelling any active login, deleting OAuth credentials
    /// inside its isolated profile directory, invalidating cached models, and returning updated auth status.
    pub fn logout(&self, launch: &ResolvedProviderLaunch) -> Result<ProviderAuthStatus, String> {
        let instance_id = launch.effective_instance_id();
        self.cancel_login(instance_id);
        let profile_dir = resolve_profile_dir(launch);
        if profile_dir.is_dir() {
            let _ = clear_oauth_credentials(&profile_dir);
            invalidate_model_catalog_cache(&profile_dir);
        }
        Ok(inspect_auth_status(launch, &profile_dir))
    }
}

/// Outcome of supervising one Antigravity login child process.
enum LoginProcessOutcome {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Spawns a bounded line-forwarding reader task for a login subprocess stdio pipe,
/// skipping oversized lines (>64 KiB) without stopping pipe drainage.
fn spawn_login_output_forwarder<R>(pipe: Option<R>, tx: &mpsc::Sender<String>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let Some(stream) = pipe else {
        return;
    };
    let sender = tx.clone();
    tokio::spawn(async move {
        let mut reader = SkippingLineReader::new(stream, MAX_LOGIN_LINE_BYTES);
        while let Ok(Some(line)) = reader.next_line().await {
            if sender.send(line).await.is_err() {
                break;
            }
        }
    });
}

/// Processes one stdout/stderr line from `agy acp --login`, emitting validated OAuth URLs or recording
/// the latest redacted diagnostic line.
async fn process_login_output_line(
    line: &str,
    instance_id: &str,
    secret_values: &[String],
    emitted_url: &mut bool,
    startup_deadline: &mut Option<Instant>,
    last_error_line: &mut Option<String>,
    events: &mpsc::Sender<AntigravityAuthEvent>,
) {
    if !*emitted_url && let Some(url) = extract_and_validate_oauth_url(line) {
        *emitted_url = true;
        *startup_deadline = None;
        let _ = events
            .send(AntigravityAuthEvent::AuthUrl {
                instance_id: instance_id.to_string(),
                url,
            })
            .await;
        return;
    }
    let trimmed = line.trim();
    if !trimmed.is_empty() {
        let scrubbed = redact_secrets_with_values(trimmed, secret_values);
        *last_error_line = Some(scrubbed.chars().take(200).collect());
    }
}

/// Emits the final `AntigravityAuthEvent` and cleans up the child tree if cancelled or timed out.
async fn finalize_login_outcome(
    instance_id: String,
    launch: &ResolvedProviderLaunch,
    profile_dir: &std::path::Path,
    child: &mut ManagedChild,
    outcome: LoginProcessOutcome,
    last_error_line: Option<String>,
    events: &mpsc::Sender<AntigravityAuthEvent>,
) {
    match outcome {
        LoginProcessOutcome::Cancelled => {
            let _ = timeout(Duration::from_secs(3), child.kill_tree()).await;
            let _ = events
                .send(AntigravityAuthEvent::Cancelled { instance_id })
                .await;
        }
        LoginProcessOutcome::TimedOut => {
            let _ = timeout(Duration::from_secs(3), child.kill_tree()).await;
            let _ = events
                .send(AntigravityAuthEvent::Failed {
                    instance_id,
                    reason: "Antigravity login timed out; please try again".into(),
                })
                .await;
        }
        LoginProcessOutcome::Exited(Ok(status)) if status.success() => {
            let auth = inspect_auth_status(launch, profile_dir);
            let _ = events
                .send(AntigravityAuthEvent::Completed { instance_id, auth })
                .await;
        }
        LoginProcessOutcome::Exited(Ok(status)) => {
            let detail = last_error_line
                .map(|msg| format!("Antigravity login failed ({status}): {msg}"))
                .unwrap_or_else(|| format!("Antigravity login failed ({status})"));
            let _ = events
                .send(AntigravityAuthEvent::Failed {
                    instance_id,
                    reason: detail,
                })
                .await;
        }
        LoginProcessOutcome::Exited(Err(err)) => {
            let _ = events
                .send(AntigravityAuthEvent::Failed {
                    instance_id,
                    reason: format!("Failed waiting for Antigravity login process: {err}"),
                })
                .await;
        }
    }
}

/// Supervises one `agy acp --login` subprocess, parsing validated Google OAuth URLs, emitting
/// startup/connectivity hints, enforcing timeout/cancel tree termination, and checking final auth status.
pub(crate) async fn run_login_task(
    instance_id: String,
    launch: ResolvedProviderLaunch,
    profile_dir: std::path::PathBuf,
    mut child: ManagedChild,
    mut cancel_rx: oneshot::Receiver<()>,
    timeouts: AntigravityLoginTimeouts,
    events: mpsc::Sender<AntigravityAuthEvent>,
) {
    let _ = events
        .send(AntigravityAuthEvent::Started {
            instance_id: instance_id.clone(),
        })
        .await;

    let (line_tx, mut line_rx) = mpsc::channel::<String>(64);
    spawn_login_output_forwarder(child.take_stdout(), &line_tx);
    spawn_login_output_forwarder(child.take_stderr(), &line_tx);
    drop(line_tx);

    let now = Instant::now();
    let overall_deadline = now + timeouts.overall;
    let mut connectivity_deadline = Some(now + timeouts.connectivity_hint);
    let mut startup_deadline = Some(now + timeouts.startup_hint);
    let mut emitted_url = false;
    let mut last_error_line: Option<String> = None;
    let mut lines_open = true;

    let mut wait_fut = Box::pin(child.wait());
    let outcome = loop {
        tokio::select! {
            _ = &mut cancel_rx => break LoginProcessOutcome::Cancelled,
            _ = sleep_until(overall_deadline) => break LoginProcessOutcome::TimedOut,
            _ = async {
                match connectivity_deadline {
                    Some(dl) => sleep_until(dl).await,
                    None => std::future::pending().await,
                }
            } => {
                connectivity_deadline = None;
                let _ = events.send(AntigravityAuthEvent::Hint {
                    instance_id: instance_id.clone(),
                    code: "connectivity".into(),
                    message: "Waiting longer than expected for Google sign-in; check your network connection to Google services".into(),
                }).await;
            }
            _ = async {
                match startup_deadline {
                    Some(dl) => sleep_until(dl).await,
                    None => std::future::pending().await,
                }
            } => {
                startup_deadline = None;
                if !emitted_url {
                    let _ = events.send(AntigravityAuthEvent::Hint {
                        instance_id: instance_id.clone(),
                        code: "startup".into(),
                        message: "Preparing Antigravity sign-in environment…".into(),
                    }).await;
                }
            }
            // Guard against busy-spinning once both stdout and stderr pipes close before process exit.
            maybe_line = line_rx.recv(), if lines_open => {
                match maybe_line {
                    Some(line) => {
                        process_login_output_line(
                            &line,
                            &instance_id,
                            &launch.runtime.secret_values,
                            &mut emitted_url,
                            &mut startup_deadline,
                            &mut last_error_line,
                            &events,
                        )
                        .await;
                    }
                    None => lines_open = false,
                }
            }
            status = &mut wait_fut => break LoginProcessOutcome::Exited(status),
        }
    };

    drop(wait_fut);
    // Drain any output lines buffered in the stdout/stderr pipes after process exit so short-lived
    // failures never lose their final diagnostic line to `select!` branch scheduling.
    if matches!(outcome, LoginProcessOutcome::Exited(_)) && lines_open {
        let _ = timeout(LOGIN_OUTPUT_DRAIN_TIMEOUT, async {
            while let Some(line) = line_rx.recv().await {
                process_login_output_line(
                    &line,
                    &instance_id,
                    &launch.runtime.secret_values,
                    &mut emitted_url,
                    &mut startup_deadline,
                    &mut last_error_line,
                    &events,
                )
                .await;
            }
        })
        .await;
    }

    finalize_login_outcome(
        instance_id,
        &launch,
        &profile_dir,
        &mut child,
        outcome,
        last_error_line,
        &events,
    )
    .await;
}
