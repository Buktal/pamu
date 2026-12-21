//! Antigravity 4-method authentication inspection, strict Google OAuth URL validation,
//! and in-app login/cancel/timeout/logout controller backed by `ManagedChild`.

use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_adapter_support::{
    process::{self, ManagedChild},
    stdio::read_bounded_line,
};
use pamu_provider_api::{
    AntigravityAuthMethod, ProviderAuthStatus, ProviderDriverConfig, ProviderSettings,
    redaction::redact_secrets_with_values,
};
use serde_json::Value;
use tokio::{
    io::BufReader,
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until, timeout},
};

const MAX_OAUTH_CREDENTIAL_BYTES: u64 = 256 * 1024;
const MAX_LOGIN_LINE_BYTES: usize = 64 * 1024;

use crate::{
    discovery::locate_agy,
    env::build_antigravity_env,
    profile::{
        ANTIGRAVITY_OAUTH_CREDENTIAL_FILES, RunTempGuard, clear_oauth_credentials,
        configured_auth_method, invalidate_model_catalog_cache, prepare_profile_dir,
        resolve_profile_dir, sweep_stale_run_temp_dirs,
    },
};

/// Checks whether a Vertex AI Application Default Credentials file is configured and present.
/// An explicit instance `GOOGLE_APPLICATION_CREDENTIALS` entry disables falling back to host ADC paths.
fn has_agent_platform_adc_credentials(settings: &ProviderSettings) -> bool {
    if let Some((_, raw_path)) = settings
        .runtime
        .environment
        .iter()
        .rev()
        .find(|(key, _)| key == "GOOGLE_APPLICATION_CREDENTIALS")
    {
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
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .is_some_and(|home| {
            PathBuf::from(home)
                .join(".config")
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

/// Live lifecycle events emitted during an in-app Antigravity OAuth login session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AntigravityAuthEvent {
    Started {
        instance_id: String,
    },
    AuthUrl {
        instance_id: String,
        url: String,
    },
    Hint {
        instance_id: String,
        code: String,
        message: String,
    },
    Completed {
        instance_id: String,
        auth: ProviderAuthStatus,
    },
    Cancelled {
        instance_id: String,
    },
    Failed {
        instance_id: String,
        reason: String,
    },
}

/// Inspects pre-session authentication readiness for an Antigravity instance without spawning `agy`.
pub fn inspect_auth_status(settings: &ProviderSettings, profile_dir: &Path) -> ProviderAuthStatus {
    let (auth_method, gcp_project, gcp_location) = match &settings.driver_config {
        Some(ProviderDriverConfig::Antigravity(cfg)) => (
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
    let api_key = settings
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
                detail: Some("请配置 Gemini API Key".into()),
            },
        },
        AntigravityAuthMethod::AgentPlatform => {
            if api_key.is_some() {
                ProviderAuthStatus::Authenticated {
                    label: Some("Agent Platform API Key".into()),
                    account: None,
                }
            } else if let (Some(project), Some(location)) = (gcp_project, gcp_location) {
                if has_agent_platform_adc_credentials(settings) {
                    ProviderAuthStatus::Authenticated {
                        label: Some("Vertex AI / Agent Platform".into()),
                        account: Some(format!("{project} ({location})")),
                    }
                } else {
                    ProviderAuthStatus::Unknown {
                        detail: Some("已配置 GCP 项目与区域，请确认本地 ADC 凭据可用".into()),
                    }
                }
            } else {
                ProviderAuthStatus::Unauthenticated {
                    detail: Some("请配置 API Key 或 GCP 项目与区域".into()),
                }
            }
        }
        AntigravityAuthMethod::OauthBusiness => {
            let (Some(project), Some(_location)) = (gcp_project, gcp_location) else {
                return ProviderAuthStatus::Unauthenticated {
                    detail: Some("请配置 GCP 项目与区域".into()),
                };
            };
            match read_profile_oauth_account(profile_dir) {
                Some(email) => ProviderAuthStatus::Authenticated {
                    label: Some("Gemini Enterprise".into()),
                    account: email.or_else(|| Some(project.to_string())),
                },
                None => ProviderAuthStatus::Unauthenticated {
                    detail: Some("请先完成企业 Google 账号登录".into()),
                },
            }
        }
        AntigravityAuthMethod::OauthPersonal => match read_profile_oauth_account(profile_dir) {
            Some(email) => ProviderAuthStatus::Authenticated {
                label: Some("Google Account".into()),
                account: email,
            },
            None if settings.runtime.data_dir.is_some() => ProviderAuthStatus::Unauthenticated {
                detail: Some("请先登录 Google 账号".into()),
            },
            None => ProviderAuthStatus::Unknown { detail: None },
        },
    }
}

/// Checks whether the isolated profile contains a valid OAuth credential file and extracts any email label.
fn read_profile_oauth_account(profile_dir: &Path) -> Option<Option<String>> {
    for filename in ANTIGRAVITY_OAUTH_CREDENTIAL_FILES {
        let path = profile_dir.join(filename);
        let Ok(file) = File::open(&path) else {
            continue;
        };
        if !file.metadata().is_ok_and(|meta| meta.is_file()) {
            continue;
        }
        let mut raw = String::new();
        if file
            .take(MAX_OAUTH_CREDENTIAL_BYTES + 1)
            .read_to_string(&mut raw)
            .is_err()
            || raw.len() as u64 > MAX_OAUTH_CREDENTIAL_BYTES
        {
            continue;
        }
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

/// Single-instance-locked controller managing in-app Antigravity OAuth login, cancellation, and logout.
#[derive(Clone, Default)]
pub struct AntigravityAuthController {
    in_flight: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl AntigravityAuthController {
    /// Starts an interactive OAuth login subprocess for one Antigravity instance and streams lifecycle events.
    pub fn start_login(
        &self,
        settings: ProviderSettings,
        timeouts: AntigravityLoginTimeouts,
    ) -> Result<mpsc::Receiver<AntigravityAuthEvent>, String> {
        let method = configured_auth_method(&settings);
        match method {
            AntigravityAuthMethod::OauthPersonal => {}
            AntigravityAuthMethod::OauthBusiness => {
                let has_gcp = matches!(
                    &settings.driver_config,
                    Some(ProviderDriverConfig::Antigravity(cfg))
                        if cfg.gcp_project.as_deref().is_some_and(|s| !s.trim().is_empty())
                        && cfg.gcp_location.as_deref().is_some_and(|s| !s.trim().is_empty())
                );
                if !has_gcp {
                    return Err("企业 Google OAuth 登录前请先填写 GCP 项目与区域".into());
                }
            }
            AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform => {
                return Err("当前认证方式不需要 OAuth 登录，请直接配置 API Key 或 GCP 参数".into());
            }
        }

        let instance_id = settings.effective_instance_id().to_string();
        let executable = locate_agy(&settings)?;
        if let Some(data_dir) = settings.runtime.data_dir.as_deref() {
            sweep_stale_run_temp_dirs(data_dir);
        }
        let profile_dir = prepare_profile_dir(&settings)?;
        let temp_guard = RunTempGuard::create(
            settings.runtime.data_dir.as_deref(),
            &format!("login-{instance_id}"),
        )?;

        let (env_remove, env_set) =
            build_antigravity_env(&settings, &profile_dir, temp_guard.path());
        let mut command = process::cli_command(&executable)?;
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

        let (cancel_tx, cancel_rx) = oneshot::channel();
        {
            let mut active = self.in_flight.lock().expect("lock poisoned");
            if active.contains_key(&instance_id) {
                return Err("该 Antigravity 实例已有正在进行的登录流程".into());
            }
            active.insert(instance_id.clone(), cancel_tx);
        }

        let child = match ManagedChild::spawn(command) {
            Ok(child) => child,
            Err(error) => {
                if let Ok(mut active) = self.in_flight.lock() {
                    active.remove(&instance_id);
                }
                return Err(error);
            }
        };

        let (tx, rx) = mpsc::channel(32);
        let in_flight = self.in_flight.clone();
        tokio::spawn(async move {
            let _guard = temp_guard;
            run_login_task(
                instance_id.clone(),
                settings,
                profile_dir,
                child,
                cancel_rx,
                timeouts,
                tx,
            )
            .await;
            if let Ok(mut active) = in_flight.lock() {
                active.remove(&instance_id);
            }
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
        if let Some(tx) = sender {
            let _ = tx.send(());
            true
        } else {
            false
        }
    }

    /// Cancels all active Antigravity login flows (called during desktop host shutdown).
    pub fn cancel_all(&self) {
        let mut active = self.in_flight.lock().expect("lock poisoned");
        for (_, tx) in active.drain() {
            let _ = tx.send(());
        }
    }

    /// Logs out an Antigravity instance by cancelling any active login, deleting OAuth credentials
    /// inside its isolated profile directory, invalidating cached models, and returning updated auth status.
    pub fn logout(&self, settings: &ProviderSettings) -> Result<ProviderAuthStatus, String> {
        let instance_id = settings.effective_instance_id();
        self.cancel_login(instance_id);
        let profile_dir = resolve_profile_dir(settings);
        if profile_dir.is_dir() {
            let _ = clear_oauth_credentials(&profile_dir);
            invalidate_model_catalog_cache(&profile_dir);
        }
        Ok(inspect_auth_status(settings, &profile_dir))
    }
}

/// Outcome of supervising one Antigravity login child process.
enum LoginProcessOutcome {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Spawns a bounded line-forwarding reader task for a login subprocess stdio pipe.
fn spawn_login_output_forwarder<R>(pipe: Option<R>, tx: &mpsc::Sender<String>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let Some(stream) = pipe else {
        return;
    };
    let sender = tx.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stream);
        while let Ok(Some(line)) = read_bounded_line(&mut reader, MAX_LOGIN_LINE_BYTES).await {
            if sender.send(line).await.is_err() {
                break;
            }
        }
    });
}

/// Emits the final `AntigravityAuthEvent` and cleans up the child tree if cancelled or timed out.
async fn finalize_login_outcome(
    instance_id: String,
    settings: &ProviderSettings,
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
                    reason: "Antigravity 登录超时，请重试".into(),
                })
                .await;
        }
        LoginProcessOutcome::Exited(Ok(status)) if status.success() => {
            let auth = inspect_auth_status(settings, profile_dir);
            let _ = events
                .send(AntigravityAuthEvent::Completed { instance_id, auth })
                .await;
        }
        LoginProcessOutcome::Exited(Ok(status)) => {
            let detail = last_error_line
                .map(|msg| format!("Antigravity 登录失败（{status}）：{msg}"))
                .unwrap_or_else(|| format!("Antigravity 登录失败（{status}）"));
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
                    reason: format!("无法等待 Antigravity 登录进程：{err}"),
                })
                .await;
        }
    }
}

/// Supervises one `agy acp --login` subprocess, parsing validated Google OAuth URLs, emitting
/// startup/connectivity hints, enforcing timeout/cancel tree termination, and checking final auth status.
pub(crate) async fn run_login_task(
    instance_id: String,
    settings: ProviderSettings,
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
                    message: "等待 Google 登录响应较久，请确认网络可访问 Google 账号服务".into(),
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
                        message: "Antigravity 正在初始化登录环境，请稍候…".into(),
                    }).await;
                }
            }
            // Guard against busy-spinning once both stdout and stderr pipes close before process exit.
            maybe_line = line_rx.recv(), if lines_open => {
                match maybe_line {
                    Some(line) if !emitted_url => {
                        if let Some(url) = extract_and_validate_oauth_url(&line) {
                            emitted_url = true;
                            startup_deadline = None;
                            let _ = events.send(AntigravityAuthEvent::AuthUrl {
                                instance_id: instance_id.clone(),
                                url,
                            }).await;
                        } else if !line.trim().is_empty() {
                            let scrubbed = redact_secrets_with_values(
                                line.trim(),
                                &settings.runtime.secret_values,
                            );
                            last_error_line = Some(scrubbed.chars().take(200).collect());
                        }
                    }
                    Some(line) if !line.trim().is_empty() => {
                        let scrubbed = redact_secrets_with_values(
                            line.trim(),
                            &settings.runtime.secret_values,
                        );
                        last_error_line = Some(scrubbed.chars().take(200).collect());
                    }
                    Some(_) => {}
                    None => lines_open = false,
                }
            }
            status = &mut wait_fut => break LoginProcessOutcome::Exited(status),
        }
    };

    drop(wait_fut);
    finalize_login_outcome(
        instance_id,
        &settings,
        &profile_dir,
        &mut child,
        outcome,
        last_error_line,
        &events,
    )
    .await;
}
