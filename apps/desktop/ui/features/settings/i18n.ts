/**
 * Bilingual copy for application settings and archived thread management.
 * Owned alongside `features/settings` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const settingsLocale = defineLocaleBundle({
  "zh-CN": {
    settings: {
      backToWorkspace: "返回工作区",
      searchPlaceholder: "搜索设置",
      searchLabel: "搜索设置",
      groupBasic: "基础设置",
      groupData: "数据与存储",
      groupDiagnostics: "诊断与信息",
      navGeneral: "常规",
      navProviders: "模型与 Provider",
      navAppearance: "外观",
      navShortcuts: "键盘快捷键",
      navUsage: "使用统计",
      navArchive: "归档管理",
      navDataStorage: "数据与存储",
      navAbout: "关于与诊断",
      archiveTitle: "归档管理",
      archiveDescription:
        "查看、搜索与整理已归档会话，可随时只读打开、恢复回主列表或永久删除以释放本地空间。",
      noSearchMatch: "没有匹配的设置项",
      generalTitle: "常规",
      generalDescription: "配置界面语言及基础使用习惯，修改后立即生效。",
      general: {
        terminalShell: {
          label: "默认终端 Shell",
          description:
            "指定内置终端默认启动的 Shell 可执行文件路径或名称；留空则自动探测平台默认 Shell。修改仅对后续新建或重启的终端会话生效，不中断当前运行中的终端。",
          placeholder: "留空以自动探测（当前探测：{{shell}}）",
          placeholderFallback: "留空以自动探测，例如 pwsh、bash 或 /bin/zsh",
          browseAction: "浏览…",
          saveAction: "保存",
          resetAction: "恢复自动探测",
          autoDetectedStatus: "当前生效：自动探测（{{shell}}）",
          configuredStatus:
            "当前生效：自定义设置（{{shell}}）· 平台自动探测：{{autoShell}}",
          envOverrideTitle: "环境变量 PAMU_TERMINAL_SHELL 正在生效",
          envOverrideDescription:
            "当前进程已设置环境变量 PAMU_TERMINAL_SHELL={{shell}}，其优先级高于此处保存的默认终端 Shell 设置。",
          savedNotice: "已保存，后续新建或重启终端会话将使用该配置。",
          errorTooLong: "终端 Shell 路径长度不能超过 {{max}} 个字符。",
          errorControlChars: "终端 Shell 路径不能包含空字符（NUL）或换行符。",
          errorSaveFailed:
            "保存默认终端 Shell 设置失败，已回滚到上次保存的值。",
        },
        worktreesDirectory: {
          label: "受管 Worktree 目录",
          description:
            "可选配置 Pamu 创建受管 Worktree 的本地根目录；留空则使用默认路径（Pamu 用户数据目录/worktrees）。更换目录后，先前目录中的历史受管 Worktree 仍会被持续识别。",
          placeholder: "留空使用默认目录（{{dir}}）",
          placeholderFallback:
            "留空使用默认目录，或输入绝对路径（例如 D:\\PamuWorktrees）",
          browseAction: "浏览…",
          saveAction: "保存",
          resetAction: "恢复默认",
          defaultStatus: "当前生效：默认目录（{{dir}}）",
          configuredStatus:
            "当前生效：自定义目录（{{dir}}）· 默认目录：{{defaultDir}}",
          previousDirectoriesNotice:
            "已保留 {{count}} 个历史受管目录记录，旧目录中的受管 Worktree 仍可正常管理。",
          savedNotice: "已保存，后续新建的受管 Worktree 将创建在此目录下。",
          errorTooLong: "受管 Worktree 目录路径长度不能超过 {{max}} 个字符。",
          errorControlChars:
            "受管 Worktree 目录路径不能包含控制字符或空字符（NUL）。",
          errorNotAbsolute:
            "受管 Worktree 目录必须是完整的绝对路径（不支持相对路径）。",
          errorParentTraversal:
            "受管 Worktree 目录路径不能包含上级目录跳转（..）。",
          errorFilesystemRoot:
            "受管 Worktree 目录不能直接设为磁盘或文件系统根目录。",
          errorSaveFailed:
            "保存受管 Worktree 目录失败，请确认路径有效且未指向系统根目录后重试。",
        },
        outboundProxy: {
          label: "全局网络代理",
          description:
            "统一管理宿主 HTTP 请求、自动更新器及所有 Provider / Git 子进程的出站代理策略。",
          modeSystem: "跟随系统代理",
          modeDirect: "直连（禁用代理）",
          modeCustom: "自定义代理",
          urlLabel: "代理地址",
          urlPlaceholder: "http://127.0.0.1:7890 或 socks5://127.0.0.1:1080",
          noProxyLabel: "不走代理的地址（NO_PROXY，可选）",
          noProxyPlaceholder: "localhost,127.0.0.1,::1",
          saveAction: "保存代理设置",
          savedNotice: "已保存并实时生效。",
          errorInvalidUrl:
            "自定义代理地址必须以 http://、https://、socks5:// 或 socks5h:// 开头并包含有效主机名。",
        },
        externalEditor: {
          label: "首选外部编辑器",
          description:
            "一键在外部 IDE 或编辑器中打开工作区目录或代码文件（例如 code、cursor、zed 或可执行文件完整路径）。留空将自动探测。",
          placeholder: "例如 code、cursor、zed 或编辑器完整路径",
          saveAction: "保存",
          clearAction: "清空",
          savedNotice: "已保存首选外部编辑器。",
        },
        closeToTray: {
          label: "关闭窗口时最小化到系统托盘",
          description:
            "点击主窗口关闭按钮时隐藏至后台托盘继续运行活跃会话；从托盘菜单或 Ctrl+Q 可彻底退出。",
        },
      },
      languageLabel: "界面语言",
      languageHint: "跟随系统或手动固定为简体中文 / English。",
      languageSystem: "跟随系统",
      languageZh: "简体中文",
      languageEn: "English",
      appearanceTitle: "外观",
      appearanceDescription:
        "切换浅色、深色或跟随系统，并分别配置界面字号、代码字号与原生整页缩放。",
      appearanceInterfaceTitle: "界面设置",
      appearanceInterfaceDescription:
        "自定义应用的主题外观、主界面基础字号与窗口整页缩放。",
      appearanceCodeTitle: "代码设置",
      appearanceCodeDescription:
        "单独控制代码块、Diff 与只读源码预览的等宽排版字号。",
      themeLabel: "主题模式",
      themeHint: "采用中性舒适灰黑与纯净浅色，适合长时间阅读与编码。",
      themeSystem: "跟随系统",
      themeLight: "浅色",
      themeDark: "深色",
      uiFontSizeLabel: "界面字号",
      uiFontSizeHint:
        "独立调整主界面文本基础字号（12–20px，默认 14px），按 Enter 或失焦提交，Esc 还原。",
      codeFontSizeLabel: "代码字号",
      codeFontSizeHint:
        "独立调整代码块、Diff 与预览正文等宽字号（12–20px，默认 13px），按 Enter 或失焦提交，Esc 还原。",
      fontSizeResetAction: "重置",
      uiZoomLabel: "原生整页缩放",
      uiZoomHint:
        "按 80%–150% 对整个 WebView 进行原生整页缩放（与界面/代码字号独立），也可随时使用快捷键调整。",
      uiZoomReset: "重置 100%",
      uiZoomDecreaseAria: "缩小界面",
      uiZoomIncreaseAria: "放大界面",
      shortcutsTitle: "键盘快捷键",
      shortcutsDescription:
        "输入法组合态下自动让位给选词，避免误触应用快捷键。",
      shortcutColumnAction: "命令",
      shortcutColumnKeys: "快捷键",
      shortcutNewTask: "新建任务",
      shortcutSearchThreads: "搜索会话与历史消息",
      shortcutToggleSidebar: "展开或收起侧栏",
      shortcutToggleSidePane: "展开或收起右侧文件与变更面板",
      shortcutToggleTerminal: "展开或收起底部集成终端",
      shortcutFindInThread: "在当前会话内搜索",
      shortcutOpenModelPicker: "打开模型与思考强度选择器",
      shortcutCycleReasoningEffort: "循环切换思考强度",
      shortcutCyclePermissionMode: "切换当前会话权限模式",
      shortcutZoomIn: "放大界面缩放",
      shortcutZoomOut: "缩小界面缩放",
      shortcutZoomReset: "重置界面缩放为 100%",
      shortcutOpenSettings: "打开全局设置",
      shortcutQuitApp: "退出 Pamu",
      shortcutCloseView: "返回工作区",
      aboutTitle: "关于与诊断",
      aboutDescription:
        "查看当前版本、版本说明与更新设置，启动与运行故障统一带有错误编号。",
      versionLabel: "当前版本",
      packagingLabel: "安装形态",
      releaseNotesLabel: "当前版本说明",
      releaseNotesSummary:
        "在 GitHub Releases 查看当前版本与历史版本的完整变更日志与签名安装包。",
      viewReleasesAction: "查看 GitHub Releases",
      feedbackLabel: "问题反馈与建议",
      feedbackSummary:
        "遇到安装、Provider 或运行问题时，可附带 Pamu 错误编号与脱敏诊断包提交反馈。",
      reportBugAction: "反馈问题",
      autoCheckUpdatesLabel: "自动检查更新",
      autoCheckUpdatesHint:
        "应用启动 15 秒后及每 6 小时静默检查一次新版本，仅提示状态，绝不静默后台下载或打断当前工作。",
      logDirLabel: "本地日志目录",
      logDirUnavailable: "仅在桌面宿主内可用",
      openLogDir: "打开日志目录",
      exportDiagnosticBundle: "导出诊断包",
    },
    archive: {
      sectionTitle: "已归档的会话",
      deleteAllAction: "全部永久删除",
      deleteFilteredAction: "删除筛选结果",
      searchPlaceholder: "搜索已归档会话…",
      sortLabel: "排序方式",
      sortUpdated: "更新时间",
      sortCreated: "创建时间",
      workspaceFilterLabel: "按工作区筛选",
      allWorkspaces: "所有工作区",
      groupCount: "{{count}} 个会话",
      groupActions: "{{name}} 的归档操作",
      restoreAllInGroup: "全部恢复",
      deleteAllInGroup: "全部永久删除",
      restoreAction: "恢复",
      restoreToContinue: "恢复会话",
      deleteSingleAria: "永久删除 {{title}}",
      showMore: "显示更多（剩余 {{count}} 条）",
      workspaceUnavailableSuffix: "目录已移走",
      loading: "正在加载已归档会话…",
      loadFailed: "无法加载已归档会话列表，请重试。",
      retry: "重试",
      empty:
        "暂无已归档会话。在侧栏会话菜单中选择「归档」后，会话会显示在这里。",
      noMatches: "没有匹配当前筛选条件的已归档会话。",
      archivedBadge: "已归档",
      readOnlyBannerTitle: "已归档 · 只读",
      readOnlyBannerSubtitle: "该会话已归档，当前仅支持只读浏览与搜索。",
      readOnlyBannerArchivedAt: "归档于 {{time}} · 当前为只读浏览模式",
      composerReadOnlyNotice:
        "已归档会话处于只读状态，恢复回主列表后即可继续发送消息。",
      batchDeleteAllTarget: "全部已归档会话（共 {{count}} 个）",
      batchDeleteFilteredTarget:
        "当前筛选结果中的已归档会话（共 {{count}} 个）",
      batchDeleteGroupTarget:
        "工作区「{{name}}」下的已归档会话（共 {{count}} 个）",
    },
  },
  "en-US": {
    settings: {
      backToWorkspace: "Back to workspace",
      searchPlaceholder: "Search settings",
      searchLabel: "Search settings",
      groupBasic: "General",
      groupData: "Data & Storage",
      groupDiagnostics: "Diagnostics",
      navGeneral: "General",
      navProviders: "Providers & Agents",
      navAppearance: "Appearance",
      navShortcuts: "Keyboard shortcuts",
      navUsage: "Usage Stats",
      navArchive: "Archive",
      navDataStorage: "Data & Storage",
      navAbout: "About & Diagnostics",
      archiveTitle: "Archive Management",
      archiveDescription:
        "Browse, search, restore, or permanently delete archived sessions to reclaim local disk space.",
      noSearchMatch: "No matching settings",
      generalTitle: "General",
      generalDescription:
        "Configure language and core preferences; changes apply immediately.",
      general: {
        terminalShell: {
          label: "Default terminal shell",
          description:
            "Specify an executable path or name for the integrated terminal shell; leave blank to auto-detect the platform default. Changes apply to newly created or restarted terminal sessions without interrupting running terminals.",
          placeholder: "Leave blank to auto-detect (detected: {{shell}})",
          placeholderFallback:
            "Leave blank to auto-detect, e.g. pwsh, bash, or /bin/zsh",
          browseAction: "Browse…",
          saveAction: "Save",
          resetAction: "Reset to auto",
          autoDetectedStatus: "Active shell: auto-detected ({{shell}})",
          configuredStatus:
            "Active shell: custom setting ({{shell}}) · Auto-detected: {{autoShell}}",
          envOverrideTitle:
            "PAMU_TERMINAL_SHELL environment override is active",
          envOverrideDescription:
            "This process has PAMU_TERMINAL_SHELL={{shell}} set, which takes precedence over the saved setting here.",
          savedNotice:
            "Saved. Newly created or restarted terminal sessions will use this setting.",
          errorTooLong: "Terminal shell path cannot exceed {{max}} characters.",
          errorControlChars:
            "Terminal shell path cannot contain NUL or newline characters.",
          errorSaveFailed:
            "Failed to save default terminal shell setting; reverted to the previous value.",
        },
        worktreesDirectory: {
          label: "Managed worktree directory",
          description:
            "Optional local root folder where Pamu creates managed Git worktrees; leave blank to use the default (<Pamu user data directory>/worktrees). Previously created worktrees remain recognized after changing directories.",
          placeholder: "Leave blank to use default ({{dir}})",
          placeholderFallback:
            "Leave blank to use default, or enter an absolute path (e.g. D:\\PamuWorktrees)",
          browseAction: "Browse…",
          saveAction: "Save",
          resetAction: "Reset to default",
          defaultStatus: "Active directory: default ({{dir}})",
          configuredStatus:
            "Active directory: custom ({{dir}}) · Default: {{defaultDir}}",
          previousDirectoriesNotice:
            "{{count}} previous directory record(s) retained so existing managed worktrees remain manageable.",
          savedNotice:
            "Saved. Newly created managed worktrees will be placed under this directory.",
          errorTooLong:
            "Managed worktree directory path cannot exceed {{max}} characters.",
          errorControlChars:
            "Managed worktree directory path cannot contain control or NUL characters.",
          errorNotAbsolute:
            "Managed worktree directory must be a full absolute path.",
          errorParentTraversal:
            "Managed worktree directory path cannot contain parent traversal (..).",
          errorFilesystemRoot:
            "Managed worktree directory cannot be a drive or filesystem root.",
          errorSaveFailed:
            "Failed to save managed worktree directory; check that the path is valid and not a filesystem root.",
        },
        outboundProxy: {
          label: "Global outbound proxy",
          description:
            "Controls outbound proxy routing for host HTTP requests, the updater, and all Provider / Git subprocesses.",
          modeSystem: "Follow system proxy",
          modeDirect: "Direct (disable proxy)",
          modeCustom: "Custom proxy",
          urlLabel: "Proxy URL",
          urlPlaceholder: "http://127.0.0.1:7890 or socks5://127.0.0.1:1080",
          noProxyLabel: "Bypass list (NO_PROXY, optional)",
          noProxyPlaceholder: "localhost,127.0.0.1,::1",
          saveAction: "Save proxy",
          savedNotice: "Saved and applied immediately.",
          errorInvalidUrl:
            "Custom proxy URL must use http://, https://, socks5://, or socks5h:// with a valid host.",
        },
        externalEditor: {
          label: "Preferred external editor",
          description:
            "Used when opening a workspace folder or file in an external IDE (e.g. code, cursor, zed, or a full executable path). Leave blank to auto-detect.",
          placeholder: "e.g. code, cursor, zed, or full path",
          saveAction: "Save",
          clearAction: "Clear",
          savedNotice: "Preferred external editor saved.",
        },
        closeToTray: {
          label: "Minimize to system tray on close",
          description:
            "Hide the main window to the system tray when closing so active turns keep running; quit from the tray menu or Ctrl+Q.",
        },
      },
      languageLabel: "Interface language",
      languageHint: "Follow OS locale or pin Simplified Chinese / English.",
      languageSystem: "System",
      languageZh: "简体中文",
      languageEn: "English",
      appearanceTitle: "Appearance",
      appearanceDescription:
        "Switch light, dark, or system mode, and independently configure UI font size, code font size, and native page zoom.",
      appearanceInterfaceTitle: "Interface",
      appearanceInterfaceDescription:
        "Customize the application theme, base UI font size, and native window zoom.",
      appearanceCodeTitle: "Code",
      appearanceCodeDescription:
        "Independently control monospace typography for code blocks, diffs, and file previews.",
      themeLabel: "Theme mode",
      themeHint:
        "Comfortable matte neutral charcoal and crisp light surfaces for long sessions.",
      themeSystem: "System",
      themeLight: "Light",
      themeDark: "Dark",
      uiFontSizeLabel: "UI font size",
      uiFontSizeHint:
        "Independently scale base interface text (12–20px, default 14px). Press Enter or blur to commit, Esc to revert.",
      codeFontSizeLabel: "Code font size",
      codeFontSizeHint:
        "Independently scale monospace code blocks, diffs, and previews (12–20px, default 13px). Press Enter or blur to commit, Esc to revert.",
      fontSizeResetAction: "Reset",
      uiZoomLabel: "Native page zoom",
      uiZoomHint:
        "Scale the entire WebView natively between 80% and 150% independently of UI/code font sizes, or use zoom shortcuts anytime.",
      uiZoomReset: "Reset 100%",
      uiZoomDecreaseAria: "Zoom out",
      uiZoomIncreaseAria: "Zoom in",
      shortcutsTitle: "Keyboard shortcuts",
      shortcutsDescription:
        "Yields to active IME composition so CJK input is never interrupted.",
      shortcutColumnAction: "Action",
      shortcutColumnKeys: "Shortcut",
      shortcutNewTask: "New task",
      shortcutSearchThreads: "Search sessions & history",
      shortcutToggleSidebar: "Toggle sidebar",
      shortcutToggleSidePane: "Toggle right files & changes pane",
      shortcutToggleTerminal: "Toggle bottom integrated terminal",
      shortcutFindInThread: "Find in thread",
      shortcutOpenModelPicker: "Open model & reasoning picker",
      shortcutCycleReasoningEffort: "Cycle reasoning effort",
      shortcutCyclePermissionMode: "Cycle session permission mode",
      shortcutZoomIn: "Zoom in",
      shortcutZoomOut: "Zoom out",
      shortcutZoomReset: "Reset zoom to 100%",
      shortcutOpenSettings: "Open settings",
      shortcutQuitApp: "Quit Pamu",
      shortcutCloseView: "Return to workspace",
      aboutTitle: "About & Diagnostics",
      aboutDescription:
        "Inspect the current version, release notes, and update preferences; failures carry a traceable incident number.",
      versionLabel: "Version",
      packagingLabel: "Package",
      releaseNotesLabel: "Current release notes",
      releaseNotesSummary:
        "Browse full changelogs and signed desktop installers for this and previous versions on GitHub Releases.",
      viewReleasesAction: "View GitHub Releases",
      feedbackLabel: "Feedback & issues",
      feedbackSummary:
        "Report bugs with a Pamu Error ID and redacted diagnostic bundle, or share ideas on GitHub.",
      reportBugAction: "Report a bug",
      autoCheckUpdatesLabel: "Automatically check for updates",
      autoCheckUpdatesHint:
        "Runs a quiet update check 15 seconds after launch and every 6 hours in the background. Never auto-downloads or interrupts active work.",
      logDirLabel: "Local log directory",
      logDirUnavailable: "Available inside the desktop host",
      openLogDir: "Open log folder",
      exportDiagnosticBundle: "Export diagnostic bundle",
    },
    archive: {
      sectionTitle: "Archived sessions",
      deleteAllAction: "Delete all permanently",
      deleteFilteredAction: "Delete filtered",
      searchPlaceholder: "Search archived sessions…",
      sortLabel: "Sort by",
      sortUpdated: "Updated",
      sortCreated: "Created",
      workspaceFilterLabel: "Filter by workspace",
      allWorkspaces: "All workspaces",
      groupCount: "{{count}} session(s)",
      groupActions: "Archive actions for {{name}}",
      restoreAllInGroup: "Restore all",
      deleteAllInGroup: "Delete all permanently",
      restoreAction: "Restore",
      restoreToContinue: "Restore session",
      deleteSingleAria: "Delete {{title}} permanently",
      showMore: "Show more ({{count}} remaining)",
      workspaceUnavailableSuffix: "Moved",
      loading: "Loading archived sessions…",
      loadFailed: "Could not load archived sessions. Please retry.",
      retry: "Retry",
      empty:
        "No archived sessions yet. Archive a session from the sidebar menu to view it here.",
      noMatches: "No archived sessions match the current filters.",
      archivedBadge: "Archived",
      readOnlyBannerTitle: "Archived · Read-only",
      readOnlyBannerSubtitle:
        "This session is archived and can be browsed or searched read-only.",
      readOnlyBannerArchivedAt: "Archived {{time}} · Read-only preview",
      composerReadOnlyNotice:
        "Archived sessions are read-only. Restore this session to continue sending messages.",
      batchDeleteAllTarget: "All archived sessions ({{count}})",
      batchDeleteFilteredTarget: "Filtered archived sessions ({{count}})",
      batchDeleteGroupTarget: "Archived sessions in {{name}} ({{count}})",
    },
  },
});
