/**
 * Bilingual copy for desktop update checks, download progress, and install/restart prompts.
 * Owned alongside `features/updater` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const updaterLocale = defineLocaleBundle({
  "zh-CN": {
    updater: {
      packagingUnknown: "标准版",
      checkAction: "检查更新",
      checkingAction: "正在检查…",
      retryCheckAction: "重试检查",
      viewUpdateAction: "查看更新",
      viewProgressAction: "查看进度",
      downloadAction: "下载更新",
      retryDownloadAction: "重试下载",
      restartAndInstallAction: "重启并安装更新",
      retryInstallAction: "重试安装",
      manualDownloadAction: "前往下载安装包",
      laterAction: "稍后",
      backgroundDownloadAction: "后台下载",
      closeAction: "关闭",
      pillAvailable: "发现更新",
      pillDownloading: "下载中",
      pillReady: "更新就绪",
      pillTooltipAvailable: "发现新版本 v{{version}}，点击查看更新说明",
      pillTooltipDownloading: "正在下载 v{{version}}（{{progress}}）",
      pillTooltipDownloadingSimple: "正在下载 v{{version}}",
      pillTooltipReady: "v{{version}} 已验签就绪，点击重启并安装",
      statusIdle: "尚未检查更新",
      statusChecking: "正在检查新版本…",
      statusUpToDate: "当前已是最新版本",
      statusUpToDateCheckedAt: "当前已是最新版本（检查于 {{time}}）",
      statusAvailable: "发现新版本 v{{version}}",
      statusDownloading: "正在下载 v{{version}}…",
      statusDownloadingProgress: "正在下载 v{{version}}（{{progress}}）",
      statusDownloaded: "v{{version}} 已下载并完成签名校验，可重启安装",
      statusPreparing: "正在安全收敛会话与子进程，准备交接安装…",
      statusInstalling: "正在启动安装程序并重启 Pamu…",
      statusDisabledDesktop: "当前构建环境未启用应用内更新",
      statusDisabledPreview: "应用内更新仅在桌面端运行时可用",
      dialogTitleAvailable: "发现 Pamu v{{version}}",
      dialogTitleDownloading: "正在下载 Pamu v{{version}}",
      dialogTitleDownloaded: "Pamu v{{version}} 已准备就绪",
      dialogTitlePreparing: "正在准备安装更新",
      dialogTitleInstalling: "正在安装并重启 Pamu",
      dialogTitleError: "更新未能完成",
      dialogTitleIdle: "检查更新",
      dialogTitleConfirmExit: "确认安全退出并安装更新",
      dialogDescriptionAvailable:
        "更新包下载后将强制执行 Ed25519 签名校验，确认后才会安装。",
      dialogDescriptionDownloading:
        "你可以关闭此窗口继续在后台下载，完成后再决定何时重启安装。",
      dialogDescriptionDownloaded:
        "新版本已通过 Ed25519 签名校验，重启后将自动完成升级。",
      dialogDescriptionPreparing:
        "正在等待在途任务收敛并回收 Agent 与内置终端子进程，请勿关闭窗口。",
      dialogDescriptionInstalling: "正在移交安装包并重启 Pamu，请稍候片刻。",
      dialogDescriptionConfirmExit:
        "当前仍有运行中的会话或待处理交互请求。确认重启后，Pamu 将先安全停止并回收全部本地子进程，再安装更新。",
      versionTransition: "v{{current}} → v{{target}}",
      releaseNotesHeading: "版本说明",
      releaseNotesEmpty:
        "此版本未附带更新日志，可前往 GitHub Releases 查看详情。",
      downloadProgressLabel: "下载进度",
      manualUpdateTitle: "当前为 {{packaging}} 安装形态，需手动下载更新",
      manualUpdateDescription:
        "通过系统包管理器安装的包不支持应用内覆写升级。请前往 GitHub Releases 下载新版安装包（或切换至 AppImage 以获得应用内自动更新）。",
      errorContextCheck: "检查更新失败",
      errorContextDownload: "下载更新失败",
      errorContextVerify: "更新包签名校验失败",
      errorContextInstall: "启动更新安装失败",
      errorContextGeneric: "更新操作失败",
      messageDisabledByEnv: "已通过 PAMU_DISABLE_AUTO_UPDATE 禁用自动更新。",
      messageEndpointInvalidUrl:
        "更新源地址格式无效，请检查 PAMU_UPDATE_ENDPOINT 配置。",
      messageEndpointHttpsRequired:
        "PAMU_UPDATE_ENDPOINT 仅允许 https:// 地址。",
      messageEndpointEmbeddedCredentials: "更新源地址不允许包含内嵌凭据。",
      messageCheckFailed: "检查更新失败，请检查网络连接后重试。",
      messageDownloadFailed: "下载更新包失败，请检查网络连接后重试。",
      messageDownloadSizeExceeded:
        "更新包体积超过 512 MiB 安全上限，已中止下载。",
      messageDownloadTimeout: "更新包下载超时，请检查网络连接后重试。",
      messageSignatureVerificationFailed:
        "更新包 Ed25519 签名校验失败，已拒收该安装包。",
      messageDataActionInProgress:
        "正在执行数据库导出、恢复或重置操作，请稍后再安装更新。",
      messageVersionWithdrawn: "该更新版本已被撤回，已取消安装并清理本地缓存。",
      messageVersionSuperseded:
        "检测到更新版本已变更，请重新下载最新版本后再安装。",
      messageHostExiting: "应用正在退出或安装更新，请稍候。",
      messageInstallFailed: "启动更新安装程序失败，现有安装未受影响。",
      messageInstallFailedPostSettlement:
        "安装更新失败，后台会话已安全结算，确认后将自动重启 Pamu。",
      errorFallbackMessage:
        "未改动现有安装。请检查网络连接后重试，或凭下方错误编号排查本地日志。",
      errorIdLabel: "Pamu 错误编号",
      reportIssueAction: "反馈问题",
      confirmActiveSummary:
        "当前共有 {{turns}} 个活跃会话轮次、{{approvals}} 条待处理交互请求。",
      confirmBackAction: "返回",
      confirmRestartAction: "确认重启并安装",
    },
  },
  "en-US": {
    updater: {
      packagingUnknown: "Standard",
      checkAction: "Check for updates",
      checkingAction: "Checking…",
      retryCheckAction: "Retry check",
      viewUpdateAction: "View update",
      viewProgressAction: "View progress",
      downloadAction: "Download update",
      retryDownloadAction: "Retry download",
      restartAndInstallAction: "Restart & install update",
      retryInstallAction: "Retry install",
      manualDownloadAction: "Download installer",
      laterAction: "Later",
      backgroundDownloadAction: "Download in background",
      closeAction: "Close",
      pillAvailable: "Update",
      pillDownloading: "Downloading",
      pillReady: "Update ready",
      pillTooltipAvailable:
        "Pamu v{{version}} is available. Click to view release notes.",
      pillTooltipDownloading: "Downloading Pamu v{{version}} ({{progress}})",
      pillTooltipDownloadingSimple: "Downloading Pamu v{{version}}",
      pillTooltipReady: "Pamu v{{version}} is verified and ready to install.",
      statusIdle: "Not checked yet",
      statusChecking: "Checking for updates…",
      statusUpToDate: "You are up to date",
      statusUpToDateCheckedAt: "You are up to date (checked {{time}})",
      statusAvailable: "Pamu v{{version}} is available",
      statusDownloading: "Downloading v{{version}}…",
      statusDownloadingProgress: "Downloading v{{version}} ({{progress}})",
      statusDownloaded:
        "v{{version}} is downloaded and verified; ready to restart",
      statusPreparing:
        "Settling active sessions and subprocesses before install…",
      statusInstalling: "Launching installer and restarting Pamu…",
      statusDisabledDesktop: "In-app updates are disabled in this build",
      statusDisabledPreview:
        "In-app updates are available only in the desktop app",
      dialogTitleAvailable: "Pamu v{{version}} is available",
      dialogTitleDownloading: "Downloading Pamu v{{version}}",
      dialogTitleDownloaded: "Pamu v{{version}} is ready to install",
      dialogTitlePreparing: "Preparing update installation",
      dialogTitleInstalling: "Installing and restarting Pamu",
      dialogTitleError: "Update could not be completed",
      dialogTitleIdle: "Software update",
      dialogTitleConfirmExit: "Confirm safe exit & update",
      dialogDescriptionAvailable:
        "Downloaded packages are verified against Pamu's Ed25519 signature before installation.",
      dialogDescriptionDownloading:
        "You can close this dialog to keep downloading in the background and restart when ready.",
      dialogDescriptionDownloaded:
        "The update passed Ed25519 signature verification and will install on restart.",
      dialogDescriptionPreparing:
        "Waiting for active work to settle and reclaiming Agent and terminal subprocesses.",
      dialogDescriptionInstalling:
        "Handing off to the installer and restarting Pamu…",
      dialogDescriptionConfirmExit:
        "Active sessions or pending requests are still open. Confirming will safely stop and reclaim all local subprocesses before installing the update.",
      versionTransition: "v{{current}} → v{{target}}",
      releaseNotesHeading: "Release notes",
      releaseNotesEmpty:
        "No release notes were included. Visit GitHub Releases for full details.",
      downloadProgressLabel: "Download progress",
      manualUpdateTitle: "Manual download required for {{packaging}} installs",
      manualUpdateDescription:
        "Package-manager installations cannot be updated in place. Download the latest package from GitHub Releases (or use the AppImage build for in-app auto-updates).",
      errorContextCheck: "Update check failed",
      errorContextDownload: "Update download failed",
      errorContextVerify: "Update signature verification failed",
      errorContextInstall: "Update installation failed",
      errorContextGeneric: "Update action failed",
      messageDisabledByEnv:
        "Automatic updates are disabled via PAMU_DISABLE_AUTO_UPDATE.",
      messageEndpointInvalidUrl:
        "The update endpoint URL is invalid. Check PAMU_UPDATE_ENDPOINT.",
      messageEndpointHttpsRequired:
        "PAMU_UPDATE_ENDPOINT must use an https:// URL.",
      messageEndpointEmbeddedCredentials:
        "Update endpoint URLs must not contain embedded credentials.",
      messageCheckFailed:
        "Failed to check for updates. Check your network connection and retry.",
      messageDownloadFailed:
        "Failed to download the update package. Check your network connection and retry.",
      messageDownloadSizeExceeded:
        "The update package exceeded the 512 MiB safety limit and was aborted.",
      messageDownloadTimeout:
        "The update download timed out. Check your network connection and retry.",
      messageSignatureVerificationFailed:
        "Ed25519 signature verification failed; the downloaded package was rejected.",
      messageDataActionInProgress:
        "A database export, restore, or reset is in progress. Try installing the update later.",
      messageVersionWithdrawn:
        "This update release was withdrawn. Installation was cancelled and the local cache was cleared.",
      messageVersionSuperseded:
        "A newer release is now available. Download the latest version before installing.",
      messageHostExiting:
        "Pamu is already exiting or installing an update. Please wait.",
      messageInstallFailed:
        "Could not start the update installer. Your current installation was not modified.",
      messageInstallFailedPostSettlement:
        "Failed to install the update. Active sessions have been safely settled; Pamu will restart once confirmed.",
      errorFallbackMessage:
        "Your current installation was not modified. Check your network and retry, or inspect local logs with the error ID below.",
      errorIdLabel: "Pamu Error ID",
      reportIssueAction: "Report issue",
      confirmActiveSummary:
        "{{turns}} active session turn(s) and {{approvals}} pending request(s) are still open.",
      confirmBackAction: "Back",
      confirmRestartAction: "Confirm restart & install",
    },
  },
});
