/**
 * Bilingual copy for first-run onboarding, Provider setup, authentication, and multi-instance management.
 * Owned alongside `features/providers` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const providersLocale = defineLocaleBundle({
  "zh-CN": {
    onboarding: {
      title: "连接本地 Coding Agent",
      description:
        "内置支持 Claude Code、Codex、Google Antigravity、OpenCode 与 Pi。优先复用本机已安装 CLI 与登录态，也可一键安装后进入主工作台。",
      checking: "正在检测本机已安装的 Coding Agent…",
      configureInSettings: "在智能体市场中管理",
      configureProxy: "配置网络代理",
      skipForNow: "稍后配置，先进入工作台",
      enterWorkbench: "进入主工作台",
    },
    provider: {
      tagNative: "原生",
      tagAcp: "ACP",
      tagHttp: "HTTP/SSE",
      tagRpc: "RPC",
      codexName: "Codex",
      codexShortName: "Codex",
      codexSubtitle: "OpenAI 官方本地 Coding Agent CLI（codex app-server）",
      codexPathWindows: "留空以自动探测，例如 C:\\...\\codex.exe 或 codex.cmd",
      codexPathUnix: "留空以自动探测，例如 /usr/local/bin/codex",
      codexLoginHint:
        "按终端提示完成 ChatGPT 登录，或在本机环境中配置 OPENAI_API_KEY。",
      codexHomePathLabel: "Codex 隔离配置目录（CODEX_HOME）",
      codexHomePathHint:
        "为多账号实例指定独立目录以隔离登录态与配置；留空使用系统默认目录。",
      codexShadowHomeLabel: "仅隔离认证的 Shadow 目录（可选）",
      codexShadowHomeHint:
        "仅隔离 auth.json 等认证文件，同时共享技能与历史目录。",
      claudeName: "Claude Code",
      claudeShortName: "Claude Code",
      claudeSubtitle:
        "Anthropic 官方本地 Coding Agent CLI（需本机 Node.js 24+）",
      claudePathWindows:
        "留空以自动探测，例如 C:\\...\\claude.exe 或 claude.cmd",
      claudePathUnix: "留空以自动探测，例如 ~/.local/bin/claude",
      claudeLoginHint:
        "运行后按终端提示登录 Anthropic 账户，或配置 ANTHROPIC_API_KEY。",
      claudeHomePathLabel: "Claude 隔离配置目录（CLAUDE_CONFIG_DIR）",
      claudeHomePathHint:
        "为个人/公司等多账号实例指定独立配置目录；留空沿用默认 ~/.claude。",
      antigravityName: "Google Antigravity",
      antigravityShortName: "Antigravity",
      antigravitySubtitle: "Google Antigravity 专属 ACP CLI（agy acp）",
      antigravityPathWindows:
        "留空以自动探测，例如 %LOCALAPPDATA%\\agy\\bin\\agy.exe",
      antigravityPathUnix: "留空以自动探测，例如 ~/.local/bin/agy",
      antigravityLoginHint:
        "支持在上方选择认证方式并直接应用内一键登录/登出，多实例独立隔离。",
      opencodeName: "OpenCode",
      opencodeShortName: "OpenCode",
      opencodeSubtitle:
        "OpenCode 2.x 原生 HTTP/SSE Agent（支持本机与远端服务）",
      opencodePathWindows:
        "留空以自动探测，例如 %USERPROFILE%\\.opencode\\bin\\opencode.exe",
      opencodePathUnix: "留空以自动探测，例如 ~/.opencode/bin/opencode",
      opencodeLoginHint:
        "本机模式可在终端运行登录命令，远端模式请填写服务地址与密码。",
      opencodeAuthUnknownHint:
        "OpenCode 2.x 已可连接；凭据与模型将在开启线程或刷新目录时校验。",
      opencodeServerUrlLabel: "远端 OpenCode 2.x 服务地址（可选）",
      opencodeServerUrlPlaceholder:
        "留空自动托管本机服务，或填写 http://host:4096",
      opencodeServerUrlHint:
        "留空时 Pamu 将按需在本机拉起并复用 opencode serve；填写后直连远端 2.x 服务。",
      opencodePasswordLabel: "远端服务访问密码（Basic Auth，独立凭据存储）",
      piName: "Pi",
      piShortName: "Pi",
      piSubtitle: "Pi Coding Agent CLI（pi --mode rpc + 内嵌审批扩展）",
      piPathWindows: "留空以自动探测，例如 C:\\...\\pi.cmd",
      piPathUnix: "留空以自动探测，例如 /usr/local/bin/pi",
      piLoginHint:
        "在终端配置 Pi 对应模型提供方密钥，或在下方自定义环境变量中安全保存。",
      piAuthUnknownHint: "Pi CLI 已可启动；模型提供方凭据将在开启线程时校验。",
      piLaunchArgsLabel: "自定义启动参数（launchArgs）",
      piLaunchArgsPlaceholder: "例如 --model sonnet --no-telemetry",
      piLaunchArgsHint:
        "避免覆盖保留参数 --mode / --extension / --session，否则探测阶段会拦截报错。",
      acpName: "通用 ACP（本地命令）",
      acpShortName: "通用 ACP",
      acpSubtitle: "接入任意符合 Agent Client Protocol 的本地命令与字面参数",
      acpPathWindows: "例如 C:\\Tools\\my-acp-agent.exe",
      acpPathUnix: "例如 /usr/local/bin/my-acp-agent",
      acpLoginHint:
        "通用 ACP 代理的认证方式由目标命令自行管理，可按需填写认证方法 ID 或环境变量。",
      acpAuthUnknownHint:
        "通用 ACP 代理将在原生会话握手（initialize）阶段协商能力与认证状态。",
      acpCommandPathLabel: "ACP 可执行命令路径",
      acpArgsLabel: "字面参数列表（逐行传递，不做 Shell 拆分）",
      acpArgsHint: "每一行对应一个独立 argv 参数，完整保留空格与引号字面值。",
      acpAddArg: "添加参数",
      acpArgsEmpty: "暂无启动参数，可点击「添加参数」逐项追加。",
      acpArgPlaceholder: "输入单个字面参数，例如 --acp",
      acpAuthMethodIdLabel: "认证方法 ID（可选）",
      acpAuthMethodIdPlaceholder: "留空使用代理默认认证方式",
      acpCommandRequired: "请填写通用 ACP 的本地可执行命令路径。",
      groupBuiltin: "内置 Provider",
      groupCustomAcp: "通用 ACP 实例",
      groupCustomAcpEmpty:
        "尚未添加自定义通用 ACP 代理，可随时添加本地命令接入任意 ACP Agent。",
      addAcpCta: "添加本地 ACP",
      instanceQuotaLabel: "实例数量",
      addInstanceButton: "添加实例",
      addInstanceTitle: "添加 Provider 实例",
      addInstanceDescription:
        "为 5 家内置 Provider 创建多账号/远端实例，或添加通用 ACP 本地命令（当前 {{count}} / {{max}}）。",
      addSelectProvider: "选择 Provider 类型",
      addInstanceSubmit: "创建实例",
      displayNameLabel: "实例显示名称",
      displayNamePlaceholder: "例如 Claude 工作账号 / 远端 OpenCode",
      displayNameRequired: "请填写实例显示名称。",
      accentColorLabel: "颜色标识",
      invalidServerUrl: "服务地址必须为有效的 http:// 或 https:// URL。",
      limitReachedError:
        "Provider 实例数量已达上限（最多 {{max}} 个），请先删除不需要的实例。",
      defaultBadge: "默认",
      setAsDefault: "设为默认",
      deleteInstance: "删除",
      deleteInstanceTitle: "删除 Provider 实例？",
      deleteInstanceDescription:
        "确认删除「{{name}}」？该实例在独立凭据存储中保存的密钥将被同步清理。",
      deleteInstanceHistoryPreserved:
        "已关联该实例的历史线程记录会完整保留，可继续只读浏览与导出，但不可再发送新消息。",
      deleteInstanceConfirm: "确认删除",
      toggleInstanceEnabled: "启用或禁用 {{name}}",
      enabledLabel: "已启用",
      disabledLabel: "已禁用",
      statusSectionTitle: "运行状态与安装/升级",
      statusReady: "已就绪",
      statusUnauthenticated: "未登录",
      statusAuthUnknown: "登录状态未知",
      statusPathInvalid: "路径失效",
      statusCliMissing: "未检测到 CLI",
      statusUnavailable: "环境未就绪",
      statusChecking: "检测中",
      statusDisabled: "已禁用",
      recheck: "重新检测",
      recheckAll: "全部重新检测",
      probing: "检测中…",
      cliCardTitle: "CLI 可执行文件",
      cliLaunchable: "可启动",
      cliUnavailable: "不可用",
      cliMissingHint:
        "未在系统 PATH 或默认安装目录检测到该 CLI，可一键安装或手动指定路径。",
      cliPathInvalidHint:
        "当前手动指定的路径无效或不可执行，请检查路径或恢复自动检测。",
      cliUnavailableHint:
        "CLI 环境未满足启动条件，请查看下方诊断信息并修复后重新检测。",
      copyPath: "复制可执行文件路径",
      installerTitle: "官方原渠道命令引导",
      installerInspecting: "正在加载官方原渠道命令…",
      installerChannelInstall: "安装命令 · 官方渠道：{{channel}}",
      installerChannelUpgrade: "升级命令 · 官方渠道：{{channel}}",
      installerUnavailableHint: "桌面端运行时可加载官方原渠道安装与升级命令。",
      copyManualCommand: "复制命令",
      runInTerminal: "在内置终端运行",
      commandSentToTerminal:
        "已发送到 Pamu 内置终端，命令完成后请点击上方「重新检测」。",
      guidanceChannelOfficialPowerShell: "官方 PowerShell 安装脚本",
      guidanceChannelOfficialShell: "官方 Shell 安装脚本",
      guidanceChannelCliSelfUpdate: "CLI 官方自更新",
      guidanceChannelOfficialDocs: "官方文档",
      guidanceChannelNpmGlobal: "npm 全局安装",
      guidanceChannelOpenCodeCli: "OpenCode CLI",
      guidanceChannelNpmNpx: "npm / npx",
      guidanceChannelUvTool: "uv tool",
      guidanceChannelOfficialWebsite: "官方网站",
      guidanceTemplateClaudeInstallPowerShell:
        "在用户终端执行官方 PowerShell 安装脚本，安装后系统终端与 Pamu 共用同一 claude CLI。",
      guidanceTemplateClaudeInstallShell:
        "在用户终端执行官方 Shell 安装脚本，安装后系统终端与 Pamu 共用同一 claude CLI。",
      guidanceTemplateClaudeUpgrade:
        "调用 Claude Code 官方自更新命令升级本机 CLI；如由外部包管理器安装请使用原包管理器升级。",
      guidanceTemplateClaudeUninstall:
        "若通过 npm 全局安装可直接运行此命令卸载；若通过官方脚本或 Homebrew 安装请参照官方文档移除。",
      guidanceTemplateCodexInstall:
        "通过 npm 全局安装官方 Codex CLI，安装后系统终端与 Pamu 共用同一入口。",
      guidanceTemplateCodexUpgrade:
        "通过 npm 升级全局 Codex CLI 至最新版本；如通过 Homebrew 安装请使用 brew upgrade codex。",
      guidanceTemplateCodexUninstall:
        "在用户终端运行以卸载全局 npm 版 Codex CLI，此操作不会删除 Pamu 历史线程记录。",
      guidanceTemplateAntigravityInstallPowerShell:
        "执行 Google Antigravity 官方 PowerShell 安装/更新脚本。",
      guidanceTemplateAntigravityInstallShell:
        "执行 Google Antigravity 官方 Shell 安装/更新脚本。",
      guidanceTemplateAntigravityUninstall:
        "请参照 Google Antigravity 官方文档执行本机卸载；从 Pamu 移除实例不会卸载本机 CLI。",
      guidanceTemplateOpenCodeInstallPowerShell:
        "通过官方 PowerShell 渠道安装 OpenCode 2.x CLI（也可使用 npm install -g opencode-ai@latest）。",
      guidanceTemplateOpenCodeInstallShell:
        "通过官方 Shell 渠道安装 OpenCode 2.x CLI（也可使用 npm install -g opencode-ai@latest）。",
      guidanceTemplateOpenCodeUpgrade:
        "使用 OpenCode 2.x 官方自更新命令升级；若当前仍为 1.x，请重新运行官方安装命令或 npm install -g opencode-ai@latest。",
      guidanceTemplateOpenCodeUninstall:
        "若通过 npm 安装可运行此命令卸载；若通过官方脚本或 Homebrew 安装请参照官方文档移除。",
      guidanceTemplatePiInstall:
        "通过 npm 全局安装官方 Pi CLI，安装后即可在 Pamu 中直接复用。",
      guidanceTemplatePiUpgrade: "通过 npm 升级全局 Pi CLI 至最新版本。",
      guidanceTemplatePiUninstall:
        "在用户终端运行以卸载全局 npm 版 Pi CLI，此操作不会影响 Pamu 已保存的历史线程。",
      guidanceTemplateRegistryNpxInstall:
        "通过 npm 全局安装官方 ACP Registry 发布的 Node.js 套件，安装后可一键加入 Pamu。",
      guidanceTemplateRegistryNpxUpgrade:
        "通过 npm 将该 ACP Agent 升级至最新版本。",
      guidanceTemplateRegistryNpxUninstall:
        "在用户终端卸载全局 npm 套件；仅移除 Pamu 实例配置不会卸载本机 CLI。",
      guidanceTemplateRegistryUvxInstall:
        "通过 uv tool 安装官方 ACP Registry 发布的 Python 工具，安装后系统终端与 Pamu 共享。",
      guidanceTemplateRegistryUvxUpgrade:
        "通过 uv tool 将该 ACP Agent 升级至最新版本。",
      guidanceTemplateRegistryUvxUninstall:
        "在用户终端通过 uv tool 卸载本机 CLI；仅移除 Pamu 实例配置不会卸载本机 CLI。",
      guidanceTemplateRegistryBinaryWebsite:
        "该智能体仅提供官方独立二进制分发，请前往官网安装、升级或卸载后点击重新检测。",
      authCardTitle: "账户认证与登录",
      authWaitingCli: "待检测",
      authWaitingCliHint: "待 CLI 可启动后自动检查账户登录状态。",
      authAuthenticated: "已登录",
      authAuthenticatedFallback: "已通过本机 CLI 完成认证",
      authUnauthenticated: "未登录",
      authUnauthenticatedHint:
        "CLI 已可启动，但尚未登录账户。请完成登录后点击「重新检测」。",
      authUnknown: "未知",
      authUnknownHint:
        "CLI 已可启动，但未能提前确认账户登录状态；可先进入工作台并在开启线程时校验。",
      antigravityAuthUnknownHint:
        "Antigravity CLI 已可启动；可在下方选择认证方式或点击应用内登录。",
      agyAuthMethodLabel: "Antigravity 认证方式",
      agyAuthOauthPersonal: "Google 个人账号（OAuth）",
      agyAuthOauthBusiness: "企业 GCP（OAuth）",
      agyAuthGeminiApiKey: "Gemini API Key",
      agyAuthAgentPlatform: "Agent Platform",
      agyGcpProjectLabel: "GCP 项目 ID",
      agyGcpProjectPlaceholder: "例如 my-gcp-project",
      agyGcpLocationLabel: "GCP 区域（Location）",
      agyGcpLocationPlaceholder: "例如 us-central1",
      agyApiKeyLabel: "API Key（写入独立受限凭据存储）",
      agySignIn: "应用内登录",
      agyCancelLogin: "取消登录",
      agySignOut: "退出登录",
      agyRefreshModels: "刷新模型目录",
      agyModelsRefreshed: "已刷新 {{count}} 个模型",
      agyAuthUrlHint: "若浏览器未自动打开，可复制或点击下方认证链接：",
      copyAuthUrl: "复制登录链接",
      openAuthUrl: "在浏览器打开登录链接",
      agyLoginCompleted: "登录已完成，正在刷新实例状态。",
      agyLoginCancelled: "已取消本次登录流程。",
      authSubscribeFailed: "订阅认证状态更新失败。",
      authLoginFailed: "启动登录流程失败。",
      authCancelFailed: "取消登录流程失败。",
      authLogoutFailed: "退出登录失败。",
      authRefreshModelsFailed: "刷新模型目录失败。",
      configSectionTitle: "专属配置与环境变量",
      configSectionSubtitle:
        "敏感字段仅存入用户数据目录下的独立受限凭据存储，界面绝不回显明文。",
      apiCredentialsTitle: "API 密钥与自定义端点预设",
      apiCredentialsDescription:
        "选择常用官方或兼容端点预设，密钥将加密写入实例凭据库，与下方环境变量自动同步。",
      apiPresetsLabel: "快速预设",
      apiKeyFieldLabel: "API Key",
      baseUrlFieldLabel: "API Base URL",
      baseUrlFieldHint: "留空使用官方默认端点；可切换兼容代理或本地模型网关。",
      pathLabel: "自定义可执行文件路径",
      pathHint:
        "留空将自动从系统 PATH 与默认安装目录探测；也可直接粘贴或浏览选择文件。",
      homePathPlaceholder: "留空使用默认路径，或选择独立隔离目录",
      browse: "浏览…",
      saveAndProbe: "保存并检测",
      resetChanges: "重置未保存修改",
      unsavedChanges: "未保存",
      resetAutoDetect: "恢复自动检测",
      customModelsLabel: "自定义模型 ID（可选）",
      customModelsPlaceholder: "输入模型 ID 后按 Enter 添加",
      addModel: "添加",
      removeModel: "移除模型",
      moveUp: "上移",
      moveDown: "下移",
      removeArg: "删除参数",
      envVarsLabel: "自定义环境变量",
      envVarsHint:
        "开启「敏感」开关后，值将存入独立凭据存储且保存后仅显示脱敏占位。",
      envAddRow: "添加变量",
      envEmpty: "暂无自定义环境变量。",
      envNamePlaceholder: "变量名（如 HTTP_PROXY）",
      envValuePlaceholder: "变量值",
      envSensitiveLabel: "标记为敏感凭据",
      envSensitiveShort: "敏感",
      envRemoveRow: "删除环境变量",
      secretSavedMasked: "••••••••（已安全保存）",
      secretReplace: "覆盖",
      secretClear: "清空",
      secretKeep: "保留原值",
      secretWillClear: "保存后将清空已存凭据",
      secretEnterNewPlaceholder: "输入新密钥（不回显已存内容）",
      secretShowValue: "显示输入内容",
      secretHideValue: "隐藏输入内容",
      capabilityMatrixTitle: "能力矩阵",
      capabilityVerifiedHint:
        "如实声明该内置 Provider 经实测验证的能力支持范围。",
      capabilityNegotiatedHint:
        "以下能力已由目标 Agent 的原生会话握手（initialize）动态协商确认。",
      capabilityAcpPendingHint:
        "通用 ACP 以保守基线起步，标为「握手后协商」的能力将在首次建立原生会话后按实际握手结果自动收敛。",
      capabilityBadgeBaseline: "保守基线",
      capabilityBadgeNegotiated: "已协商",
      capTextStreaming: "流式文本输出",
      capToolProgress: "结构化工具进度",
      capInterrupt: "中断执行中的轮次",
      capApproval: "工具执行审批",
      capQuestion: "交互式追问问答",
      capResume: "原生会话恢复",
      capImageInline: "内联图片附件",
      capPdfInline: "内联 PDF 附件",
      capMaxInlineAttachmentBytes: "单附件内联上限",
      capMaxInlineTotalBytes: "单轮内联附件总上限",
      capModelCatalog: "模型目录发现",
      capSlashCommands: "原生斜杠命令",
      capHotSwitchModel: "热切模型",
      capHotSwitchPermission: "热切权限模式",
      capCompact: "上下文压缩",
      capCompactCustomInstructions: "压缩自定义指令",
      capForkSession: "线程分叉（Fork）",
      capForkAtTurn: "按轮次分叉",
      capListNativeSessions: "原生会话历史列举",
      capSubagents: "原生子 Agent 协作",
      capSubagentCancel: "单个子 Agent 停止",
      capContextUsage: "上下文窗口用量遥测",
      capDynamicCapabilities: "原生会话握手动态能力协商",
      capSupported: "支持",
      capUnsupported: "不支持",
      capNegotiatedPending: "握手后协商",
      piMcpUnsupportedTitle: "Pi 1.0 暂不支持外部 MCP",
      piMcpUnsupportedDescription:
        "Pi 当前版本仅开放内置受控工具能力，外部 MCP 服务暂不注入 Pi 线程。",
      guideTitle: "安装与登录指引",
      guideSubtitle:
        "在系统终端完成安装或登录后，回到此处点击「重新检测」即可。",
      openDocs: "查看官方文档",
      stepInstallTitle: "安装本地 CLI",
      stepLoginTitle: "登录本地账户",
      copyLoginCommand: "复制登录命令",
      copied: "已复制",
    },
  },
  "en-US": {
    onboarding: {
      title: "Connect a local Coding Agent",
      description:
        "Built-in support for Claude Code, Codex, Google Antigravity, OpenCode, and Pi. Reuses existing local installs first, or install with one click to enter the workbench.",
      checking: "Checking locally installed Coding Agents…",
      configureInSettings: "Manage in Agent Marketplace",
      configureProxy: "Configure proxy",
      skipForNow: "Skip for now",
      enterWorkbench: "Enter workbench",
    },
    provider: {
      tagNative: "Native",
      tagAcp: "ACP",
      tagHttp: "HTTP/SSE",
      tagRpc: "RPC",
      codexName: "Codex",
      codexShortName: "Codex",
      codexSubtitle: "OpenAI local Coding Agent CLI (codex app-server)",
      codexPathWindows:
        "Leave blank for auto-detect, e.g. C:\\...\\codex.exe or codex.cmd",
      codexPathUnix: "Leave blank for auto-detect, e.g. /usr/local/bin/codex",
      codexLoginHint:
        "Complete ChatGPT sign-in in your terminal, or export OPENAI_API_KEY in your shell environment.",
      codexHomePathLabel: "Codex isolated home (CODEX_HOME)",
      codexHomePathHint:
        "Specify an isolated directory for multi-account credentials and state; leave blank for system default.",
      codexShadowHomeLabel: "Auth-only shadow home (optional)",
      codexShadowHomeHint:
        "Isolates auth.json credentials while symlinking shared skills and history.",
      claudeName: "Claude Code",
      claudeShortName: "Claude Code",
      claudeSubtitle:
        "Anthropic local Coding Agent CLI (requires local Node.js 24+)",
      claudePathWindows:
        "Leave blank for auto-detect, e.g. C:\\...\\claude.exe or claude.cmd",
      claudePathUnix: "Leave blank for auto-detect, e.g. ~/.local/bin/claude",
      claudeLoginHint:
        "Complete Anthropic sign-in in your terminal, or configure ANTHROPIC_API_KEY.",
      claudeHomePathLabel: "Claude isolated config dir (CLAUDE_CONFIG_DIR)",
      claudeHomePathHint:
        "Isolate personal or work accounts in separate config directories; leave blank for ~/.claude.",
      antigravityName: "Google Antigravity",
      antigravityShortName: "Antigravity",
      antigravitySubtitle: "Google Antigravity dedicated ACP CLI (agy acp)",
      antigravityPathWindows:
        "Leave blank for auto-detect, e.g. %LOCALAPPDATA%\\agy\\bin\\agy.exe",
      antigravityPathUnix: "Leave blank for auto-detect, e.g. ~/.local/bin/agy",
      antigravityLoginHint:
        "Choose an authentication method above and sign in or sign out directly in Pamu with per-instance isolation.",
      opencodeName: "OpenCode",
      opencodeShortName: "OpenCode",
      opencodeSubtitle:
        "OpenCode 2.x native HTTP/SSE agent (local or remote server)",
      opencodePathWindows:
        "Leave blank for auto-detect, e.g. %USERPROFILE%\\.opencode\\bin\\opencode.exe",
      opencodePathUnix:
        "Leave blank for auto-detect, e.g. ~/.opencode/bin/opencode",
      opencodeLoginHint:
        "Sign in via terminal for local mode, or configure server URL and password for remote 2.x servers.",
      opencodeAuthUnknownHint:
        "OpenCode 2.x is reachable; credentials and models are verified when starting a session.",
      opencodeServerUrlLabel: "Remote OpenCode 2.x server URL (optional)",
      opencodeServerUrlPlaceholder:
        "Leave blank for managed local serve, or http://host:4096",
      opencodeServerUrlHint:
        "Leave blank to auto-spawn and share local opencode serve; enter a URL to connect to a remote 2.x server.",
      opencodePasswordLabel:
        "Server Basic Auth password (stored in secret store)",
      piName: "Pi",
      piShortName: "Pi",
      piSubtitle:
        "Pi Coding Agent CLI (pi --mode rpc + embedded approval extension)",
      piPathWindows: "Leave blank for auto-detect, e.g. C:\\...\\pi.cmd",
      piPathUnix: "Leave blank for auto-detect, e.g. /usr/local/bin/pi",
      piLoginHint:
        "Configure provider API keys in your terminal or add sensitive environment variables below.",
      piAuthUnknownHint:
        "Pi CLI can launch; provider API credentials are verified when starting a session.",
      piLaunchArgsLabel: "Custom launch arguments (launchArgs)",
      piLaunchArgsPlaceholder: "e.g. --model sonnet --no-telemetry",
      piLaunchArgsHint:
        "Reserved flags (--mode, --extension, --session) are blocked during pre-flight validation.",
      acpName: "Generic ACP (Local Command)",
      acpShortName: "Generic ACP",
      acpSubtitle:
        "Connect any Agent Client Protocol local executable with literal arguments",
      acpPathWindows: "e.g. C:\\Tools\\my-acp-agent.exe",
      acpPathUnix: "e.g. /usr/local/bin/my-acp-agent",
      acpLoginHint:
        "Authentication is managed by the target ACP agent; specify an optional auth method ID or env vars.",
      acpAuthUnknownHint:
        "Generic ACP agents negotiate capabilities and auth state during the initialize handshake.",
      acpCommandPathLabel: "ACP executable path",
      acpArgsLabel:
        "Literal command arguments (one per line, never shell-split)",
      acpArgsHint:
        "Each row is passed verbatim as one argv entry preserving spaces and punctuation.",
      acpAddArg: "Add argument",
      acpArgsEmpty:
        "No launch arguments yet. Click Add argument to append literal argv items.",
      acpArgPlaceholder: "Single literal argument, e.g. --acp",
      acpAuthMethodIdLabel: "Auth method ID (optional)",
      acpAuthMethodIdPlaceholder: "Leave blank to use agent default",
      acpCommandRequired:
        "Enter an executable command path for the generic ACP instance.",
      groupBuiltin: "Built-in Providers",
      groupCustomAcp: "Generic ACP Instances",
      groupCustomAcpEmpty:
        "No custom generic ACP agents yet. Add any local ACP-compatible command.",
      addAcpCta: "Add local ACP",
      instanceQuotaLabel: "Instances",
      addInstanceButton: "Add Instance",
      addInstanceTitle: "Add Provider Instance",
      addInstanceDescription:
        "Add an isolated account or remote server for a built-in provider, or configure a generic ACP local command ({{count}} / {{max}}).",
      addSelectProvider: "Provider type",
      addInstanceSubmit: "Create instance",
      displayNameLabel: "Display name",
      displayNamePlaceholder: "e.g. Work Claude / Remote OpenCode",
      displayNameRequired: "Enter a display name for this instance.",
      accentColorLabel: "Accent color",
      invalidServerUrl: "Server URL must be a valid http:// or https:// URL.",
      limitReachedError:
        "Provider instance limit reached (maximum {{max}}). Delete an unused instance first.",
      defaultBadge: "Default",
      setAsDefault: "Set default",
      deleteInstance: "Delete",
      deleteInstanceTitle: "Delete Provider Instance?",
      deleteInstanceDescription:
        'Delete "{{name}}"? Any stored secrets owned by this instance will be permanently removed.',
      deleteInstanceHistoryPreserved:
        "Existing sessions bound to this instance stay readable and exportable in read-only mode.",
      deleteInstanceConfirm: "Delete instance",
      toggleInstanceEnabled: "Enable or disable {{name}}",
      enabledLabel: "Enabled",
      disabledLabel: "Disabled",
      statusSectionTitle: "Runtime Status & Install / Upgrade",
      statusReady: "Ready",
      statusUnauthenticated: "Not signed in",
      statusAuthUnknown: "Auth unknown",
      statusPathInvalid: "Invalid path",
      statusCliMissing: "CLI not found",
      statusUnavailable: "Unavailable",
      statusChecking: "Checking",
      statusDisabled: "Disabled",
      recheck: "Re-check",
      recheckAll: "Re-check all",
      probing: "Checking…",
      cliCardTitle: "CLI Executable",
      cliLaunchable: "Launchable",
      cliUnavailable: "Unavailable",
      cliMissingHint:
        "No binary was found on PATH or default install directories. Install with one click or set a custom path.",
      cliPathInvalidHint:
        "The configured path could not be executed. Check the path or reset to auto-detect.",
      cliUnavailableHint:
        "A local prerequisite failed. Review the diagnostic details below and click Re-check once resolved.",
      copyPath: "Copy resolved executable path",
      installerTitle: "Official CLI Command Guide",
      installerInspecting: "Loading official command guidance…",
      installerChannelInstall:
        "Install command · Official channel: {{channel}}",
      installerChannelUpgrade:
        "Upgrade command · Official channel: {{channel}}",
      installerUnavailableHint:
        "Official CLI install and upgrade guidance loads in the desktop host.",
      copyManualCommand: "Copy command",
      runInTerminal: "Run in terminal",
      commandSentToTerminal:
        "Sent command to Pamu's integrated terminal. Click Re-check above once finished.",
      guidanceChannelOfficialPowerShell: "Official PowerShell Installer",
      guidanceChannelOfficialShell: "Official Shell Installer",
      guidanceChannelCliSelfUpdate: "CLI Self-Update",
      guidanceChannelOfficialDocs: "Official Documentation",
      guidanceChannelNpmGlobal: "npm global",
      guidanceChannelOpenCodeCli: "OpenCode CLI",
      guidanceChannelNpmNpx: "npm / npx",
      guidanceChannelUvTool: "uv tool",
      guidanceChannelOfficialWebsite: "Official Website",
      guidanceTemplateClaudeInstallPowerShell:
        "Run the official PowerShell installer in your terminal. Both your shell and Pamu share the same claude CLI.",
      guidanceTemplateClaudeInstallShell:
        "Run the official shell installer in your terminal. Both your shell and Pamu share the same claude CLI.",
      guidanceTemplateClaudeUpgrade:
        "Run the official Claude Code self-update command. If installed via an external package manager, upgrade it through that manager.",
      guidanceTemplateClaudeUninstall:
        "Run this command if installed globally via npm. If installed via the official script or Homebrew, follow the official documentation.",
      guidanceTemplateCodexInstall:
        "Install the official Codex CLI globally via npm so your shell and Pamu share the same executable.",
      guidanceTemplateCodexUpgrade:
        "Upgrade the global Codex CLI via npm. If installed via Homebrew, run brew upgrade codex instead.",
      guidanceTemplateCodexUninstall:
        "Run this in your terminal to uninstall the global npm Codex CLI. Pamu conversation history is not deleted.",
      guidanceTemplateAntigravityInstallPowerShell:
        "Run the official Google Antigravity PowerShell install or update script.",
      guidanceTemplateAntigravityInstallShell:
        "Run the official Google Antigravity shell install or update script.",
      guidanceTemplateAntigravityUninstall:
        "Follow the official Google Antigravity documentation to uninstall the local CLI. Removing an instance in Pamu does not uninstall the binary.",
      guidanceTemplateOpenCodeInstallPowerShell:
        "Install the OpenCode 2.x CLI via the official PowerShell installer (or run npm install -g opencode-ai@latest).",
      guidanceTemplateOpenCodeInstallShell:
        "Install the OpenCode 2.x CLI via the official shell installer (or run npm install -g opencode-ai@latest).",
      guidanceTemplateOpenCodeUpgrade:
        "Upgrade via OpenCode 2.x self-update. If you are still on 1.x, re-run the official installer or npm install -g opencode-ai@latest.",
      guidanceTemplateOpenCodeUninstall:
        "Run this command if installed via npm. If installed via the official script or Homebrew, follow the official documentation.",
      guidanceTemplatePiInstall:
        "Install the official Pi CLI globally via npm to use it directly in Pamu.",
      guidanceTemplatePiUpgrade:
        "Upgrade the global Pi CLI to the latest version via npm.",
      guidanceTemplatePiUninstall:
        "Run this in your terminal to uninstall the global npm Pi CLI. Saved Pamu threads are unaffected.",
      guidanceTemplateRegistryNpxInstall:
        "Install this official ACP Registry Node.js package globally via npm, then add it to Pamu.",
      guidanceTemplateRegistryNpxUpgrade:
        "Upgrade this ACP agent to the latest version via npm.",
      guidanceTemplateRegistryNpxUninstall:
        "Uninstall the global npm package in your terminal. Removing the Pamu instance alone does not uninstall the CLI.",
      guidanceTemplateRegistryUvxInstall:
        "Install this official ACP Registry Python tool via uv tool so your shell and Pamu share it.",
      guidanceTemplateRegistryUvxUpgrade:
        "Upgrade this ACP agent to the latest version via uv tool.",
      guidanceTemplateRegistryUvxUninstall:
        "Uninstall the local CLI via uv tool in your terminal. Removing the Pamu instance alone does not uninstall the CLI.",
      guidanceTemplateRegistryBinaryWebsite:
        "This agent is distributed only as an official standalone binary. Install, upgrade, or uninstall it from the official website, then refresh detection.",
      authCardTitle: "Authentication & Sign-in",
      authWaitingCli: "Pending",
      authWaitingCliHint:
        "Account login status will be checked once the CLI can launch.",
      authAuthenticated: "Signed in",
      authAuthenticatedFallback: "Authenticated via local CLI",
      authUnauthenticated: "Not signed in",
      authUnauthenticatedHint:
        "The CLI launched, but no active account was found. Sign in and click Re-check.",
      authUnknown: "Unknown",
      authUnknownHint:
        "The CLI launched, but account status could not be confirmed upfront. You can still enter the workbench and verify on session start.",
      antigravityAuthUnknownHint:
        "Antigravity CLI can launch; select an auth method or sign in directly below.",
      agyAuthMethodLabel: "Antigravity authentication method",
      agyAuthOauthPersonal: "Google Personal (OAuth)",
      agyAuthOauthBusiness: "Enterprise GCP (OAuth)",
      agyAuthGeminiApiKey: "Gemini API Key",
      agyAuthAgentPlatform: "Agent Platform",
      agyGcpProjectLabel: "GCP Project ID",
      agyGcpProjectPlaceholder: "e.g. my-gcp-project",
      agyGcpLocationLabel: "GCP Location",
      agyGcpLocationPlaceholder: "e.g. us-central1",
      agyApiKeyLabel: "API Key (stored in restricted secret store)",
      agySignIn: "Sign in",
      agyCancelLogin: "Cancel login",
      agySignOut: "Sign out",
      agyRefreshModels: "Refresh models",
      agyModelsRefreshed: "Refreshed {{count}} model(s)",
      agyAuthUrlHint:
        "If your browser did not open automatically, copy or open this link:",
      copyAuthUrl: "Copy sign-in URL",
      openAuthUrl: "Open sign-in URL in browser",
      agyLoginCompleted: "Sign-in completed. Refreshing instance status.",
      agyLoginCancelled: "Sign-in cancelled.",
      authSubscribeFailed: "Failed to subscribe to sign-in status updates.",
      authLoginFailed: "Login failed.",
      authCancelFailed: "Cancel failed.",
      authLogoutFailed: "Logout failed.",
      authRefreshModelsFailed: "Model refresh failed.",
      configSectionTitle: "Configuration & Environment",
      configSectionSubtitle:
        "Sensitive fields are written exclusively to the restricted Instance Secret Store and never echoed back.",
      apiCredentialsTitle: "API Key & Endpoint Presets",
      apiCredentialsDescription:
        "Pick an official or compatible endpoint preset. Keys are stored encrypted in the Instance Secret Store and stay synced with environment variables below.",
      apiPresetsLabel: "Quick presets",
      apiKeyFieldLabel: "API Key",
      baseUrlFieldLabel: "API Base URL",
      baseUrlFieldHint:
        "Leave blank for the official default endpoint, or set a compatible gateway / local server URL.",
      pathLabel: "Custom executable path",
      pathHint:
        "Leave blank to auto-detect from PATH and default install folders, or browse for a local binary.",
      homePathPlaceholder:
        "Leave blank for default, or choose an isolated folder",
      browse: "Browse…",
      saveAndProbe: "Save & check",
      resetChanges: "Reset changes",
      unsavedChanges: "Unsaved",
      resetAutoDetect: "Reset to auto-detect",
      customModelsLabel: "Custom model IDs (optional)",
      customModelsPlaceholder: "Type a model ID and press Enter",
      addModel: "Add",
      removeModel: "Remove model",
      moveUp: "Move up",
      moveDown: "Move down",
      removeArg: "Remove argument",
      envVarsLabel: "Environment variables",
      envVarsHint:
        "Toggle Sensitive to store values in the restricted secret store with masked placeholders.",
      envAddRow: "Add variable",
      envEmpty: "No custom environment variables configured.",
      envNamePlaceholder: "NAME (e.g. HTTP_PROXY)",
      envValuePlaceholder: "Value",
      envSensitiveLabel: "Mark as sensitive secret",
      envSensitiveShort: "Sensitive",
      envRemoveRow: "Remove environment variable",
      secretSavedMasked: "•••••••• (Saved)",
      secretReplace: "Replace",
      secretClear: "Clear",
      secretKeep: "Keep",
      secretWillClear: "Stored secret will be cleared on save",
      secretEnterNewPlaceholder:
        "Enter new secret (existing value is never echoed)",
      secretShowValue: "Show secret input",
      secretHideValue: "Hide secret input",
      capabilityMatrixTitle: "Capability Matrix",
      capabilityVerifiedHint:
        "Honest runtime capability profile verified for this built-in provider.",
      capabilityNegotiatedHint:
        "Capabilities dynamically negotiated from the agent's initialize handshake.",
      capabilityAcpPendingHint:
        "Generic ACP starts with a conservative baseline; items marked Negotiated on init resolve once a session connects.",
      capabilityBadgeBaseline: "Baseline",
      capabilityBadgeNegotiated: "Negotiated",
      capTextStreaming: "Streaming output",
      capToolProgress: "Tool progress",
      capInterrupt: "Turn interrupt",
      capApproval: "Approvals",
      capQuestion: "Questions",
      capResume: "Native resume",
      capImageInline: "Inline images",
      capPdfInline: "Inline PDF",
      capMaxInlineAttachmentBytes: "Max inline file size",
      capMaxInlineTotalBytes: "Max inline total size",
      capModelCatalog: "Model catalog",
      capSlashCommands: "Slash commands",
      capHotSwitchModel: "Hot-switch model",
      capHotSwitchPermission: "Hot-switch permission",
      capCompact: "Context compaction",
      capCompactCustomInstructions: "Compaction instructions",
      capForkSession: "Session fork",
      capForkAtTurn: "Fork at turn",
      capListNativeSessions: "Native session listing",
      capSubagents: "Native subagents",
      capSubagentCancel: "Cancel individual subagent",
      capContextUsage: "Context usage telemetry",
      capDynamicCapabilities: "Dynamic handshake negotiation",
      capSupported: "Supported",
      capUnsupported: "Unsupported",
      capNegotiatedPending: "Negotiated on init",
      piMcpUnsupportedTitle: "Pi 1.0 does not support external MCP",
      piMcpUnsupportedDescription:
        "This version of Pi supports built-in controlled tools only; external MCP servers are not injected into Pi sessions yet.",
      guideTitle: "Install & Sign-in Guide",
      guideSubtitle:
        "Run these commands in your terminal, then click Re-check above.",
      openDocs: "Official docs",
      stepInstallTitle: "Install CLI",
      stepLoginTitle: "Sign in locally",
      copyLoginCommand: "Copy login command",
      copied: "Copied",
    },
  },
});
