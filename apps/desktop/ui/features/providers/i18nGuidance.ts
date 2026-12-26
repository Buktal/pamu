/**
 * Bilingual diagnostic reason strings and CLI installation/upgrade/uninstall guidance copy
 * assembled into `providersLocale` by `i18n.ts`.
 */

export const providerGuidanceZhCN = {
  reasonAcpPathInvalid: "请填写有效的本地启动命令路径。",
  reasonAcpNotFound: "找不到程序：{{path}}",
  reasonAcpInvalidCommand: "启动命令名称格式无效。",
  reasonAcpCommandMissing: "请在下方填写该自定义智能体的启动命令。",
  reasonAcpMissingAgentId: "智能体配置缺少标识信息。",
  reasonAcpAgentNotFound: "本机未找到 {{id}}，请在探索市场查看安装说明。",
  reasonAcpProbeTimeout: "连接超时，请检查程序路径或重试。",
  reasonAcpProbeTimeoutDetail: "连接超时：{{detail}}",
  reasonAcpProbeFailed: "初始化连接失败：{{error}}",
  reasonAcpUnavailable: "该自定义智能体当前不可用。",
  reasonAgyNotFound: "未在系统中找到 agy 程序，请先安装或在下方指定路径。",
  reasonOpenCodeHttp: "OpenCode 服务返回错误（HTTP {{code}}）。",
  reasonOpenCodeUnsupportedServer: "目标地址不是支持的 OpenCode 2.x 服务。",
  reasonOpenCodeUnknownVersion: "无法识别 OpenCode 版本：{{version}}。",
  reasonOpenCodeTimeout: "连接 OpenCode 服务超时。",
  reasonOpenCodeConnectFailed: "无法连接到 OpenCode 服务。",
  reasonOpenCodeNetworkFailed: "请求 OpenCode 服务失败，请检查网络或代理。",
  reasonOpenCodeStartTimeout: "本机 OpenCode 服务启动超时。",
  reasonOpenCodeStartTimeoutDetail: "本机 OpenCode 服务启动超时：{{detail}}",
  reasonOpenCodeStartStatus: "本机 OpenCode 服务启动失败（{{status}}）。",
  reasonOpenCodeStartStatusDetail:
    "本机 OpenCode 服务启动失败（{{status}}）：{{detail}}",
  reasonOpenCodeStartFailed: "启动 OpenCode 失败：{{error}}",
  reasonExecutableNotFound: "找不到 {{name}} 程序：{{path}}",
  reasonNotOnPath: "未在系统 PATH 中找到 {{name}}。",
  reasonLaunchFailed: "无法启动 {{name}}：{{error}}",
  reasonMissingStdout: "{{name}} 缺少标准输出通道。",
  reasonMissingStderr: "{{name}} 缺少错误输出通道。",
  reasonExecFailed: "运行 {{name}} 失败：{{error}}",
  reasonExecTimeout: "运行 {{name}} 超时。",
  reasonVersionFailed: "检查 {{name}} 版本失败：{{error}}",
  reasonVersionTimeout: "检查 {{name}} 版本超时。",
  reasonVersionExitStatus: "检查 {{name}} 版本失败（{{status}}）。",
  reasonNoVersion: "{{name}} 未返回版本号。",
  reasonProcessLimitReached: "后台运行程序数量已达上限，请稍后重试。",
  reasonSpawnFailed: "启动智能体程序失败：{{error}}",
  copyManualCommand: "复制命令",
  runInTerminal: "在内置终端运行",
  commandSentToTerminal: "已发送到内置终端，完成后点击「重新检测」。",
  installerInspecting: "正在加载命令…",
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
    "在用户终端运行以卸载全局 npm 版 Codex CLI，此操作不会删除 Pamu 历史对话记录。",
  guidanceTemplateAntigravityInstallPowerShell:
    "执行 Google Antigravity 官方 PowerShell 安装/更新脚本。",
  guidanceTemplateAntigravityInstallShell:
    "执行 Google Antigravity 官方 Shell 安装/更新脚本。",
  guidanceTemplateAntigravityUninstall:
    "请参照 Google Antigravity 官方文档执行本机卸载；从 Pamu 移除智能体不会卸载本机 CLI。",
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
    "在用户终端运行以卸载全局 npm 版 Pi CLI，此操作不会影响 Pamu 已保存的历史对话。",
  guidanceTemplateRegistryNpxInstall:
    "通过 npm 全局安装官方 ACP Registry 发布的 Node.js 套件，安装后可一键加入 Pamu。",
  guidanceTemplateRegistryNpxUpgrade:
    "通过 npm 将该自定义智能体升级至最新版本。",
  guidanceTemplateRegistryNpxUninstall:
    "在用户终端卸载全局 npm 套件；仅移除 Pamu 智能体配置不会卸载本机 CLI。",
  guidanceTemplateRegistryUvxInstall:
    "通过 uv tool 安装官方 ACP Registry 发布的 Python 工具，安装后系统终端与 Pamu 共享。",
  guidanceTemplateRegistryUvxUpgrade:
    "通过 uv tool 将该自定义智能体升级至最新版本。",
  guidanceTemplateRegistryUvxUninstall:
    "在用户终端通过 uv tool 卸载本机 CLI；仅移除 Pamu 智能体配置不会卸载本机 CLI。",
  guidanceTemplateRegistryBinaryWebsite:
    "该智能体仅提供官方独立二进制分发，请前往官网安装、升级或卸载后点击重新检测。",
} as const;

export const providerGuidanceEnUS = {
  reasonAcpPathInvalid: "Enter a valid local launch command path.",
  reasonAcpNotFound: "Program not found: {{path}}",
  reasonAcpInvalidCommand: "The launch command name is invalid.",
  reasonAcpCommandMissing:
    "Enter a launch command for this custom agent below.",
  reasonAcpMissingAgentId: "This agent configuration is missing its ID.",
  reasonAcpAgentNotFound:
    "{{id}} was not found on this machine. Check Discover for install steps.",
  reasonAcpProbeTimeout: "Connection timed out. Check the path or retry.",
  reasonAcpProbeTimeoutDetail: "Connection timed out: {{detail}}",
  reasonAcpProbeFailed: "Initialization failed: {{error}}",
  reasonAcpUnavailable: "This custom agent is currently unavailable.",
  reasonAgyNotFound:
    "Could not find agy on PATH. Install it or set its path below.",
  reasonOpenCodeHttp: "OpenCode server returned HTTP {{code}}.",
  reasonOpenCodeUnsupportedServer:
    "Target server is not a supported OpenCode 2.x server.",
  reasonOpenCodeUnknownVersion: "Unrecognized OpenCode version: {{version}}.",
  reasonOpenCodeTimeout: "Timed out connecting to the OpenCode server.",
  reasonOpenCodeConnectFailed: "Could not connect to the OpenCode server.",
  reasonOpenCodeNetworkFailed:
    "Request to the OpenCode server failed. Check your network or proxy.",
  reasonOpenCodeStartTimeout: "Local OpenCode server took too long to start.",
  reasonOpenCodeStartTimeoutDetail:
    "Local OpenCode server took too long to start: {{detail}}",
  reasonOpenCodeStartStatus:
    "Local OpenCode server failed to start ({{status}}).",
  reasonOpenCodeStartStatusDetail:
    "Local OpenCode server failed to start ({{status}}): {{detail}}",
  reasonOpenCodeStartFailed: "Failed to start OpenCode: {{error}}",
  reasonExecutableNotFound: "Executable not found for {{name}}: {{path}}",
  reasonNotOnPath: "Could not find {{name}} on PATH.",
  reasonLaunchFailed: "Failed to launch {{name}}: {{error}}",
  reasonMissingStdout: "{{name}} is missing stdout.",
  reasonMissingStderr: "{{name}} is missing stderr.",
  reasonExecFailed: "{{name}} failed to run: {{error}}",
  reasonExecTimeout: "{{name}} timed out.",
  reasonVersionFailed: "Version check for {{name}} failed: {{error}}",
  reasonVersionTimeout: "Version check for {{name}} timed out.",
  reasonVersionExitStatus: "Version check for {{name}} failed ({{status}}).",
  reasonNoVersion: "{{name}} did not report a version.",
  reasonProcessLimitReached:
    "Background process limit reached. Try again later.",
  reasonSpawnFailed: "Failed to start agent process: {{error}}",
  copyManualCommand: "Copy command",
  runInTerminal: "Run in terminal",
  commandSentToTerminal:
    "Sent to the built-in terminal. Click Re-check when it finishes.",
  installerInspecting: "Loading command…",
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
    "Follow the official Google Antigravity documentation to uninstall the local CLI. Removing the agent from Pamu does not uninstall the binary.",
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
    "Run this in your terminal to uninstall the global npm Pi CLI. Saved Pamu chats are unaffected.",
  guidanceTemplateRegistryNpxInstall:
    "Install this official ACP Registry Node.js package globally via npm, then add it to Pamu.",
  guidanceTemplateRegistryNpxUpgrade:
    "Upgrade this custom agent to the latest version via npm.",
  guidanceTemplateRegistryNpxUninstall:
    "Uninstall the global npm package in your terminal. Removing the agent from Pamu alone does not uninstall the CLI.",
  guidanceTemplateRegistryUvxInstall:
    "Install this official ACP Registry Python tool via uv tool so your shell and Pamu share it.",
  guidanceTemplateRegistryUvxUpgrade:
    "Upgrade this custom agent to the latest version via uv tool.",
  guidanceTemplateRegistryUvxUninstall:
    "Uninstall the local CLI via uv tool in your terminal. Removing the agent from Pamu alone does not uninstall the CLI.",
  guidanceTemplateRegistryBinaryWebsite:
    "This agent is distributed only as an official standalone binary. Install, upgrade, or uninstall it from the official website, then refresh detection.",
} as const;
