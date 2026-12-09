/**
 * Bilingual copy for the integrated PTY terminal drawer, tabs, status banners, and context menu.
 * Owned alongside `features/terminal` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const terminalLocale = defineLocaleBundle({
  "zh-CN": {
    terminal: {
      drawerLabel: "集成终端",
      resizeHandleLabel: "调整主工作区与底部终端高度",
      tabListLabel: "终端标签列表",
      newTab: "新建终端标签",
      closeTab: "关闭终端标签 {{label}}",
      collapseDrawer: "收起终端抽屉（后台保持运行）",
      noWorkspaceTitle: "尚未选择工作区",
      noWorkspaceDescription:
        "选择或打开一个本地工作区后，即可在此启动集成终端会话。",
      creatingSession: "正在启动终端会话…",
      startFailedTitle: "终端启动失败",
      retryStart: "重试启动",
      statusStarting: "启动中",
      statusRunning: "运行中",
      statusReconnecting: "重连同步中",
      statusExited: "已退出",
      statusExitedCode: "已退出（退出码 {{code}}）",
      statusExitedSignal: "已终止（信号 {{signal}}）",
      statusError: "启动失败",
      exitedBannerCode: "终端进程已退出，退出码 {{code}}。历史输出已保留。",
      exitedBannerSignal: "终端进程已被信号 {{signal}} 终止。历史输出已保留。",
      exitedBannerGeneric: "终端进程已退出。历史输出已保留。",
      reconnectingBanner: "终端输出速率较高，正在重新拉取最新快照同步视图…",
      workspaceLimitNotice:
        "当前工作区最多打开 {{limit}} 个终端标签，请先关闭不再使用的标签。",
      globalLimitNotice:
        "全局最多同时运行 {{limit}} 个活跃终端会话，请先停止或关闭其他工作区终端。",
      writeTooLargeNotice:
        "单次终端输入不能超过 {{limitKiB}} KiB，请分段粘贴或通过脚本文件执行。",
      actionFailedNotice: "终端操作失败：{{message}}",
      dismissNotice: "关闭提示",
      stop: "停止",
      restart: "重启",
      clear: "清屏",
      close: "关闭",
      contextCopy: "复制",
      contextPaste: "粘贴",
      contextClear: "清屏",
      contextStop: "停止进程",
      contextRestart: "重启终端",
    },
  },
  "en-US": {
    terminal: {
      drawerLabel: "Integrated Terminal",
      resizeHandleLabel: "Resize workspace and bottom terminal height",
      tabListLabel: "Terminal tabs",
      newTab: "New terminal tab",
      closeTab: "Close terminal tab {{label}}",
      collapseDrawer: "Hide terminal drawer (keep running in background)",
      noWorkspaceTitle: "No workspace selected",
      noWorkspaceDescription:
        "Select or open a local workspace to launch an integrated terminal session here.",
      creatingSession: "Starting terminal session…",
      startFailedTitle: "Failed to start terminal",
      retryStart: "Retry",
      statusStarting: "Starting",
      statusRunning: "Running",
      statusReconnecting: "Reconnecting",
      statusExited: "Exited",
      statusExitedCode: "Exited (code {{code}})",
      statusExitedSignal: "Terminated ({{signal}})",
      statusError: "Failed",
      exitedBannerCode:
        "Terminal process exited with code {{code}}. Scrollback is preserved.",
      exitedBannerSignal:
        "Terminal process terminated by signal {{signal}}. Scrollback is preserved.",
      exitedBannerGeneric: "Terminal process exited. Scrollback is preserved.",
      reconnectingBanner:
        "High-volume terminal output detected; resynchronizing from the latest snapshot…",
      workspaceLimitNotice:
        "Reached the per-workspace limit of {{limit}} terminal tabs. Close an unused tab first.",
      globalLimitNotice:
        "Reached the global limit of {{limit}} active terminal sessions. Stop or close a terminal first.",
      writeTooLargeNotice:
        "Single terminal input cannot exceed {{limitKiB}} KiB. Paste in smaller chunks or run from a script file.",
      actionFailedNotice: "Terminal action failed: {{message}}",
      dismissNotice: "Dismiss notice",
      stop: "Stop",
      restart: "Restart",
      clear: "Clear",
      close: "Close",
      contextCopy: "Copy",
      contextPaste: "Paste",
      contextClear: "Clear",
      contextStop: "Stop Process",
      contextRestart: "Restart Terminal",
    },
  },
});
