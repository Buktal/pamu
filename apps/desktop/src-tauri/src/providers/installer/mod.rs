//! Built-in provider one-click install and in-place upgrade engine for the desktop host.
//! Exposes `InstallerManager` Tauri state, IPC commands, throttled `pamu://provider-install-progress`
//! events, post-success probe/catalog invalidation, and desktop exit-barrier cleanup.

pub mod channels;
pub mod discovery;
pub mod node_check;
pub mod process;
pub mod progress;
pub mod queue;

#[cfg(test)]
mod tests;

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, diagnostics,
    diagnostics::stage,
    host_contracts::{
        BuiltinDriver, InstallAction, InstallPlan, InstallStage, InstallTaskHandle,
        InstallerSnapshot, PROVIDER_INSTALL_PROGRESS_EVENT,
    },
};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host_store::settings::SettingsStore,
    lifecycle::MAIN_WINDOW,
};

use self::{
    discovery::inspect_install_plan,
    queue::{EXIT_BARRIER_WAIT_BUDGET, InstallerEngine},
};

/// Tauri managed state owning the global serial installer queue and lazy host wiring.
#[derive(Default)]
pub struct InstallerManager {
    engine: InstallerEngine,
    wired: OnceLock<()>,
}

impl InstallerManager {
    /// Lazily binds the Tauri event emitter and post-success cache invalidation/re-probe hook.
    fn ensure_wired(&self, app: &AppHandle) {
        self.wired.get_or_init(|| {
            let emit_app = app.clone();
            self.engine.set_event_sink(Arc::new(move |event| {
                match event.stage {
                    InstallStage::Queued => {
                        diagnostics::info(stage::PROVIDER, "Provider 安装/升级任务已入队");
                    }
                    InstallStage::Running => {
                        diagnostics::info(stage::PROVIDER, "开始执行 Provider 安装/升级任务");
                    }
                    InstallStage::Succeeded => {
                        diagnostics::info(stage::PROVIDER, "Provider 安装/升级任务已完成");
                    }
                    InstallStage::Cancelled => {
                        diagnostics::info(stage::PROVIDER, "Provider 安装/升级任务已取消");
                    }
                    InstallStage::Failed => {
                        diagnostics::failure(stage::PROVIDER, "Provider 安装/升级任务失败");
                    }
                    InstallStage::Output => {}
                }
                let _ = emit_app.emit_to(MAIN_WINDOW, PROVIDER_INSTALL_PROGRESS_EVENT, &event);
            }));

            let hook_app = app.clone();
            self.engine
                .set_post_success_hook(Arc::new(move |driver, instance_id| {
                    let host = hook_app.clone();
                    Box::pin(async move {
                        invalidate_and_reprobe(&host, driver, instance_id.as_deref()).await
                    })
                }));
        });
    }

    /// Cancels queued/active installer tasks and waits boundedly for process-tree termination on app exit.
    pub async fn cancel_all_and_wait(&self) {
        self.engine
            .cancel_all_and_wait(EXIT_BARRIER_WAIT_BUDGET)
            .await;
    }

    /// Returns currently running and queued installer/upgrade/uninstall tasks blocking silent desktop exit.
    pub fn active_exit_summaries(
        &self,
    ) -> Vec<pamu_agent_runtime::model::ActiveInstallerTaskSummary> {
        let snapshot = self.engine.snapshot();
        let mut items =
            Vec::with_capacity(usize::from(snapshot.active.is_some()) + snapshot.queued.len());
        for job in snapshot.active.into_iter().chain(snapshot.queued) {
            let target_id = job.target_id.unwrap_or_else(|| job.driver.clone());
            let display_name = BuiltinDriver::parse(&job.driver)
                .map(|d| d.display_name().to_string())
                .unwrap_or_else(|_| target_id.clone());
            items.push(pamu_agent_runtime::model::ActiveInstallerTaskSummary {
                task_id: job.task_id,
                target_id,
                display_name,
                action: job.action,
                stage: job.stage,
            });
        }
        items
    }

    /// Enqueues a pre-resolved marketplace install, upgrade, or safe uninstall task onto the global serial queue.
    pub fn enqueue_marketplace_task(
        &self,
        app: &AppHandle,
        request: queue::CustomInstallRequest,
    ) -> Result<InstallTaskHandle, String> {
        self.ensure_wired(app);
        self.engine.enqueue_custom(request)
    }
}

/// Invalidates cached provider catalogs (plus Antigravity's executable-fingerprint version cache)
/// for all instances of `driver` and re-probes the target instance.
async fn invalidate_and_reprobe(
    app: &AppHandle,
    driver: BuiltinDriver,
    instance_id: Option<&str>,
) -> Option<pamu_agent_runtime::model::ProviderStatus> {
    if driver == BuiltinDriver::Antigravity
        && let Ok(data_dir) = app.path().app_data_dir()
    {
        let _ = pamu_adapters::antigravity::invalidate_version_cache(&data_dir, None);
    }
    let runtime = app.try_state::<AgentRuntime>()?;
    let mut matching_ids: Vec<String> = Vec::new();
    if let Some(settings) = app.try_state::<Arc<SettingsStore>>() {
        let current = settings.current();
        for (id, inst) in current.provider_instances {
            if inst.driver == driver.driver_kind() {
                matching_ids.push(id);
            }
        }
    }

    if matching_ids.is_empty() {
        runtime
            .invalidate_provider_catalog(Some(driver.as_str()))
            .await;
    } else {
        for id in &matching_ids {
            runtime.invalidate_provider_catalog(Some(id)).await;
        }
    }

    let probe_target = instance_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| {
            driver
                .driver_kind()
                .default_instance_id()
                .map(str::to_string)
        });

    if let Some(target_id) = probe_target {
        runtime.probe_instance(&target_id).await.ok()
    } else {
        None
    }
}

/// Validates optional `instance_id` against `driver` and resolves any configured binary path override.
fn resolve_instance_binary(
    app: &AppHandle,
    driver: BuiltinDriver,
    instance_id: Option<&str>,
) -> Result<(Option<String>, Option<PathBuf>), String> {
    let normalized_id = instance_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let Some(settings) = app.try_state::<Arc<SettingsStore>>() else {
        return Ok((normalized_id, None));
    };
    let current = settings.current();
    let lookup_id = normalized_id
        .as_deref()
        .or_else(|| driver.driver_kind().default_instance_id());
    let Some(id) = lookup_id else {
        return Ok((normalized_id, None));
    };

    if let Some(instance) = current.provider_instances.get(id) {
        if instance.driver != driver.driver_kind() {
            return Err(format!(
                "Provider 实例 {id} 的驱动类型与请求 {} 不匹配",
                driver.as_str()
            ));
        }
        let binary = instance
            .config
            .binary_or_command_path()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(PathBuf::from);
        return Ok((normalized_id, binary));
    }

    if normalized_id.is_some() {
        return Err(format!("找不到 Provider 实例：{id}"));
    }
    Ok((None, None))
}

/// Inspects current CLI detection, upgrade source classification, and recommended action for a built-in provider.
#[tauri::command]
pub async fn inspect_provider_install_plan(
    main: MainWindow,
    driver: String,
    instance_id: Option<String>,
) -> HostResult<InstallPlan> {
    let builtin = BuiltinDriver::parse(&driver).map_err(|msg| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "不支持的内置 Provider 类型",
            msg,
        )
    })?;
    let (normalized_id, configured_binary) =
        resolve_instance_binary(main.app_handle(), builtin, instance_id.as_deref()).map_err(
            |msg| {
                HostCommandError::host_with_message(
                    CommandFailureCode::ProviderInstanceNotFound,
                    stage::PROVIDER,
                    "解析 Provider 安装实例失败",
                    msg,
                )
            },
        )?;
    tokio::task::spawn_blocking(move || {
        inspect_install_plan(builtin, normalized_id, configured_binary.as_deref())
    })
    .await
    .map_err(|err| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "探测 Provider 安装状态失败",
            format!("探测安装状态失败：{err}"),
        )
    })
}

/// Enqueues an official one-click installation task on the global serial installer queue.
#[tauri::command]
pub fn start_provider_install(
    main: MainWindow,
    installer: State<'_, InstallerManager>,
    driver: String,
    instance_id: Option<String>,
) -> HostResult<InstallTaskHandle> {
    let app = main.app_handle();
    installer.ensure_wired(app);
    let builtin = BuiltinDriver::parse(&driver).map_err(|msg| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "不支持的内置 Provider 类型",
            msg,
        )
    })?;
    let (normalized_id, configured_binary) =
        resolve_instance_binary(app, builtin, instance_id.as_deref()).map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "解析 Provider 安装实例失败",
                msg,
            )
        })?;
    installer
        .engine
        .enqueue(
            builtin,
            normalized_id,
            InstallAction::Install,
            configured_binary,
        )
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstallFailed,
                stage::PROVIDER,
                "创建 Provider 安装任务失败",
                msg,
            )
        })
}

/// Enqueues a high-confidence in-place upgrade task on the global serial installer queue.
#[tauri::command]
pub fn start_provider_upgrade(
    main: MainWindow,
    installer: State<'_, InstallerManager>,
    driver: String,
    instance_id: Option<String>,
) -> HostResult<InstallTaskHandle> {
    let app = main.app_handle();
    installer.ensure_wired(app);
    let builtin = BuiltinDriver::parse(&driver).map_err(|msg| {
        HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "不支持的内置 Provider 类型",
            msg,
        )
    })?;
    let (normalized_id, configured_binary) =
        resolve_instance_binary(app, builtin, instance_id.as_deref()).map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "解析 Provider 安装实例失败",
                msg,
            )
        })?;
    installer
        .engine
        .enqueue(
            builtin,
            normalized_id,
            InstallAction::Upgrade,
            configured_binary,
        )
        .map_err(|msg| {
            HostCommandError::host_with_message(
                CommandFailureCode::ProviderInstallFailed,
                stage::PROVIDER,
                "创建 Provider 升级任务失败",
                msg,
            )
        })
}

/// Cancels a queued or active installer task by ID, terminating its process tree when active.
#[tauri::command]
pub fn cancel_provider_install(
    _main: MainWindow,
    installer: State<'_, InstallerManager>,
    task_id: String,
) -> HostResult<bool> {
    Ok(installer.engine.cancel(task_id.trim()))
}

/// Returns the current global installer queue snapshot and bounded 64 KiB log tail.
#[tauri::command]
pub fn get_provider_install_status(
    _main: MainWindow,
    installer: State<'_, InstallerManager>,
) -> HostResult<InstallerSnapshot> {
    Ok(installer.engine.snapshot())
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        inspect_provider_install_plan,
        start_provider_install,
        start_provider_upgrade,
        cancel_provider_install,
        get_provider_install_status,
    ]
);
