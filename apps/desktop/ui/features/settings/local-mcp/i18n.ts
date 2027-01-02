/**
 * Bilingual Layer-B copy for Settings -> Agents -> Local MCP Service.
 * Owned alongside `features/settings/local-mcp` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const localMcpLocale = defineLocaleBundle({
  "zh-CN": {
    localMcp: {
      navLabel: "本地 MCP 服务",
      title: "本地 MCP 服务",
      cardServiceTitle: "服务与接入",
      cardPolicyTitle: "调用策略",
      enableLabel: "启用本地 MCP 服务",
      enableDescription:
        "允许本机外部 AI 工具通过标准 MCP 协议调用 Pamu 中的智能体与工作区。",
      clientSetupLabel: "本机客户端接入",
      clientSetupDescription:
        "选择目标客户端并一键写入单条 Pamu 配置，自动保留原注释与已有条目并在写入前生成 .bak 备份。",
      clientSelectAria: "选择外部客户端",
      clients: {
        antigravity: "Google Antigravity",
        claude_code: "Claude Code",
        codex: "Codex",
        cursor: "Cursor",
      },
      copyConfigAction: "复制配置",
      copiedAction: "已复制",
      configPathHint: "目标文件：{{path}}",
      clientAlreadyConfigured: "已配置",
      clientNotConfigured: "未配置",
      previewLoading: "正在加载配置预览…",
      previewErrorTitle: "无法加载客户端配置预览",
      previewErrorDescription: "无法读取目标客户端配置文件路径，请重试。",
      writeConfigAction: "写入配置",
      writingConfigAction: "正在写入…",
      writeSuccessToast: "已安全写入 {{client}} 配置",
      writeSuccessWithBackupToast: "已写入 {{client}} 配置并备份原文件",
      writeErrorTitle: "写入客户端配置失败",
      httpEnableLabel: "可选 HTTP 接入",
      httpEnableDescription:
        "面向容器、WSL 或局域网客户端开放本地 HTTP 入口，自动按客户端名称标注来源。",
      httpBindModeLabel: "监听范围",
      httpBindModeDescription:
        "默认仅限本机访问；切换到局域网时将强制校验访问令牌。",
      httpBindLoopback: "仅本机（127.0.0.1）",
      httpBindLan: "局域网（0.0.0.0）",
      httpPortLabel: "端口",
      httpPortDescription: "固定监听端口（1024–65535），首次启用时自动分配。",
      httpPortApplyAction: "应用",
      httpPortInvalid: "端口须为 1024 至 65535 之间的整数。",
      httpPortInUseTitle: "端口 {{port}} 已被占用",
      httpPortInUseDescription: "请更换空闲端口或释放该端口后重试。",
      httpRebindFreePortAction: "换用空闲端口",
      httpErrorTitle: "本地 HTTP 服务启动失败",
      httpUrlLabel: "接入地址",
      httpUrlDescription: "显式使用 127.0.0.1，避免本机 IPv6 解析延迟。",
      httpUrlLanGuidance:
        "在局域网设备、WSL 或容器中访问时，请将 <this-device-ip> 替换为本机局域网 IP。",
      copyUrlAction: "复制地址",
      copyUrlTemplateAction: "复制模板",
      httpTokenLabel: "访问令牌",
      httpTokenDescription: "重生成将立即使旧令牌失效并断开当前 HTTP 连接。",
      httpTokenLoading: "正在加载访问令牌…",
      httpTokenNotGenerated: "启用 HTTP 后自动生成",
      copyTokenAction: "复制令牌",
      regenerateTokenAction: "重生成",
      regenerateTokenConfirmTitle: "重生成访问令牌？",
      regenerateTokenConfirmDescription:
        "旧令牌将立即失效，当前通过 HTTP 连接的外部客户端会被断开，需要更新为新令牌后重新连接。",
      regenerateTokenConfirmAction: "确认重生成",
      cancelAction: "取消",
      tokenCopiedToast: "已复制访问令牌",
      tokenRegeneratedToast: "已重生成访问令牌并断开旧连接",
      defaultAgentLabel: "默认执行智能体",
      defaultAgentDescription: "外部调用未指定智能体时默认使用的账号配置。",
      defaultAgentFollowPamu: "跟随 Pamu 默认设置",
      allowModelOverrideLabel: "允许外部指定其他模型",
      allowModelOverrideDescription:
        "关闭时始终使用智能体默认模型，防止外部客户端随意切换高费用模型。",
      maxPermissionLabel: "最高权限上限",
      maxPermissionDescription:
        "限制外部调用可获得的最高写入与审批权限，审批请求始终回流 Pamu 处理。",
      permissionModes: {
        read_only: "只读",
        ask: "每次询问",
        auto_edit: "自动编辑",
        full_access: "完全访问",
      },
      defaultWorktreeLabel: "写任务默认使用独立工作副本",
      defaultWorktreeDescription:
        "在 Git 仓库中自动创建隔离工作副本，避免直接改动当前工作目录。",
      internalBridgeLabel: "启用内部智能体协同",
      internalBridgeDescription:
        "允许 Pamu 内运行的智能体跨模型委派隔离工作副本任务并调用本地工作台工具。",
      loadFailedDescription: "无法加载本地 MCP 服务状态，请重试。",
      retryAction: "重试",
    },
  },
  "en-US": {
    localMcp: {
      navLabel: "Local MCP service",
      title: "Local MCP service",
      cardServiceTitle: "Service & access",
      cardPolicyTitle: "Execution policy",
      enableLabel: "Enable Local MCP service",
      enableDescription:
        "Allow local external AI tools to call Pamu agents and workspaces over standard MCP.",
      clientSetupLabel: "Local client setup",
      clientSetupDescription:
        "Write a single Pamu entry safely into the selected client config, preserving comments and creating a .bak backup.",
      clientSelectAria: "Select external client",
      clients: {
        antigravity: "Google Antigravity",
        claude_code: "Claude Code",
        codex: "Codex",
        cursor: "Cursor",
      },
      copyConfigAction: "Copy config",
      copiedAction: "Copied",
      configPathHint: "Target file: {{path}}",
      clientAlreadyConfigured: "Already configured",
      clientNotConfigured: "Not configured",
      previewLoading: "Loading config preview…",
      previewErrorTitle: "Could not load client config preview",
      previewErrorDescription:
        "Could not read the target client config path. Please try again.",
      writeConfigAction: "Write config",
      writingConfigAction: "Writing…",
      writeSuccessToast: "Updated {{client}} config",
      writeSuccessWithBackupToast:
        "Updated {{client}} config and saved a .bak backup",
      writeErrorTitle: "Could not write client config",
      httpEnableLabel: "Optional HTTP access",
      httpEnableDescription:
        "Expose a local HTTP endpoint for containers, WSL, or LAN clients with automatic client name attribution.",
      httpBindModeLabel: "Listen scope",
      httpBindModeDescription:
        "Restricted to this machine by default; LAN exposure requires the Bearer access token.",
      httpBindLoopback: "Localhost only (127.0.0.1)",
      httpBindLan: "Local network (0.0.0.0)",
      httpPortLabel: "Port",
      httpPortDescription:
        "Persistent TCP port (1024–65535), assigned automatically on first enable.",
      httpPortApplyAction: "Apply",
      httpPortInvalid: "Port must be an integer between 1024 and 65535.",
      httpPortInUseTitle: "Port {{port}} is already in use",
      httpPortInUseDescription:
        "Switch to a free port or close the process using this port.",
      httpRebindFreePortAction: "Use free port",
      httpErrorTitle: "Local HTTP listener failed to start",
      httpUrlLabel: "Endpoint URL",
      httpUrlDescription:
        "Uses explicit 127.0.0.1 to avoid IPv6 loopback resolution delays.",
      httpUrlLanGuidance:
        "Replace <this-device-ip> with this device's LAN IP when connecting from another machine, WSL, or containers.",
      copyUrlAction: "Copy URL",
      copyUrlTemplateAction: "Copy template",
      httpTokenLabel: "Access token",
      httpTokenDescription:
        "Regenerating immediately invalidates the old token and disconnects active HTTP sessions.",
      httpTokenLoading: "Loading access token…",
      httpTokenNotGenerated: "Generated automatically when HTTP is enabled",
      copyTokenAction: "Copy token",
      regenerateTokenAction: "Regenerate",
      regenerateTokenConfirmTitle: "Regenerate access token?",
      regenerateTokenConfirmDescription:
        "The current token will stop working immediately. Active HTTP clients will be disconnected and must update to the new token to reconnect.",
      regenerateTokenConfirmAction: "Regenerate token",
      cancelAction: "Cancel",
      tokenCopiedToast: "Access token copied",
      tokenRegeneratedToast:
        "Regenerated access token and closed previous sessions",
      defaultAgentLabel: "Default agent",
      defaultAgentDescription:
        "Agent used when an external call does not specify one.",
      defaultAgentFollowPamu: "Follow Pamu default",
      allowModelOverrideLabel: "Allow external model selection",
      allowModelOverrideDescription:
        "Keep off to always use the agent's default model and prevent unexpected model switches.",
      maxPermissionLabel: "Maximum permission level",
      maxPermissionDescription:
        "Caps the permission mode granted to external calls; approvals always stay in Pamu.",
      permissionModes: {
        read_only: "Read-only",
        ask: "Ask every time",
        auto_edit: "Auto-edit",
        full_access: "Full access",
      },
      defaultWorktreeLabel: "Use worktree copy for write tasks",
      defaultWorktreeDescription:
        "Automatically isolate Git write tasks in a dedicated worktree copy instead of editing your main folder.",
      internalBridgeLabel: "Enable internal agent collaboration",
      internalBridgeDescription:
        "Allow agents running inside Pamu to delegate isolated worktree tasks across models and use workbench tools.",
      loadFailedDescription:
        "Could not load Local MCP service state. Please try again.",
      retryAction: "Retry",
    },
  },
});
