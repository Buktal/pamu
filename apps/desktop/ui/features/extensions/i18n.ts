/**
 * Bilingual copy for workspace extensions: project rules, skills, external MCP
 * settings navigation, trust review, diagnostics, and `$` composer skill selection.
 * Owned alongside `features/extensions` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const extensionsLocale = defineLocaleBundle({
  "zh-CN": {
    extensions: {
      groupTitle: "扩展",
      navExternalMcp: "外部 MCP",
      navRulesAndSkills: "规则与技能",
      scopeUserGlobal: "用户全局",
      scopeSelectorLabel: "扩展作用域",
      providerSelectorLabel: "Provider 实例",
      providerSelectorDefaultBadge: "默认",
      refresh: "刷新",
      searchPlaceholder: "搜索规则或技能...",
      searchLabel: "搜索规则或技能",
      rulesAndSkillsTitle: "规则与技能",
      rulesAndSkillsDescription:
        "只读发现当前作用域下的项目规则与技能，明确标注生效归属与覆盖关系；Pamu 绝不代为拼接规则至提示词，点击工作区条目可直接打开原文件编辑。",
      summaryCounts: "规则 {{rules}} · 技能 {{skills}}",
      diagnosticsBanner: "发现诊断：{{errors}} 个错误，{{warnings}} 个警告",
      rulesSectionTitle: "项目规则",
      rulesEmpty: "当前作用域下未发现项目规则文件。",
      rulesTruncatedHint:
        "工作区规则文件数量超过上限（32 个），其余文件已省略。",
      rulePreviewTruncated: "预览已截断（100 KiB 上限）",
      skillsSectionTitle: "技能",
      skillsEmpty: "当前作用域下未发现可用技能（SKILL.md）。",
      skillsTruncatedHint: "技能条目数量超过上限（128 个），其余条目已省略。",
      openInExternalApp: "在外部编辑器中打开原文件",
      skillDisabledBadge: "已禁用",
      toggleUserSkillLabel: "在 Pamu 技能补全中启用或禁用用户全局技能 {{name}}",
      toggleWorkspaceSkillLabel:
        "在 Pamu 技能补全中启用或禁用工作区技能 {{name}}",
      scopeBadge: {
        user_global: "用户全局",
        repo_root: "仓库根",
        subdirectory: "子目录",
        local_uncommitted: "本地未提交",
        workspace: "工作区",
        provider_native: "Provider 原生",
      },
      effectivenessBadge: {
        active: "当前生效",
        other_provider: "仅其他 Provider 识别",
        unreadable: "读取失败",
      },
      shadowsUserGlobal: "覆盖用户全局同名技能",
      shadowedByWorkspace: "已被工作区同名技能覆盖",
      recognizedBy: "识别方：{{providers}}",
      composerSkillPopoverTitle: "工作区技能",
      composerSkillNoMatches: "未找到匹配「{{token}}」的技能",
      composerSkillEmpty: "当前工作区暂无可用技能",
      composerSkillKeyboardHint: "↑↓ 选择 · Enter / Tab 插入 · Esc 关闭",
      mcpPlaceholderTitle: "外部 MCP",
      mcpPlaceholderDescription:
        "统一管理用户级与工作区外部 MCP 服务、脱敏审查授权与连接诊断。",
      mcp: {
        title: "外部 MCP",
        description:
          "统一管理用户级与工作区外部 MCP 服务，查看各家 Provider 原有配置与冲突裁决，并在单一视图中完成脱敏授权审查、测试连接与排障。",
        addServer: "新增外部 MCP",
        editServer: "编辑外部 MCP",
        cloneServer: "复制",
        deleteServer: "删除",
        deleteConfirmTitle: "删除外部 MCP 服务？",
        deleteConfirmDescription:
          "将永久移除「{{name}}」配置及其关联凭据，且立即从当前线程撤销其工具。",
        searchPlaceholder: "搜索外部 MCP 名称或来源...",
        searchLabel: "搜索外部 MCP",
        sectionUserTitle: "Pamu 用户级外部 MCP",
        sectionUserEmpty:
          "尚未配置用户级外部 MCP 服务。点击右上角「新增外部 MCP」添加。",
        sectionWorkspaceTitle: "工作区发现的外部 MCP（.mcp.json）",
        sectionWorkspaceEmpty:
          "当前工作区未发现 .mcp.json 声明的外部 MCP 服务。",
        sectionWorkspaceGlobalHint:
          "切换到具体工作区以查看其 .mcp.json 声明与授权状态。",
        sectionNativeTitle: "Provider 原有配置（只读）",
        sectionNativeEmpty:
          "未在各家 Provider 配置文件中发现只读原生 MCP 配置。",
        importToPamu: "导入到 Pamu",
        importSuccessNotice: "已将「{{name}}」导入 Pamu 外部 MCP 清单",
        importOverwrittenNotice: "已使用原生配置覆盖更新「{{name}}」",
        importRedactedReminderNotice:
          "已导入「{{name}}」，部分脱敏凭据仍为空，可随时在编辑中补填",
        workspaceTruncatedHint:
          "工作区 .mcp.json 声明数量超过上限（64 个），其余条目已省略。",
        worktreeSharedTrustBanner:
          "当前处于受管 Worktree，授权记录与父工作区共享，无需重复审查；撤销授权也将同步生效。",
        nativeConfigNoticeTitle: "协议受限的原生工作区配置（只读提示）",
        nativeConfigNoticeSubtitle:
          "底层协议无法以参数阻断以下工作区文件，Pamu 绝不会代为自动放行工作区 MCP，请留意对应工具自身行为：",
        untrustedBannerTitle: "发现 {{count}} 个待授权的工作区外部 MCP",
        untrustedBannerStaleHint:
          "部分 .mcp.json 条目内容已变更，原授权已自动失效，需重新审查。",
        reviewAndAuthorize: "审查并授权",
        reviewAll: "批量审查并授权",
        revokeAll: "一键撤销工作区授权",
        revokeItem: "撤销授权",
        testConnection: "测试连接",
        testingConnection: "测试中...",
        toolCount: "{{count}} 个工具",
        toolsListTitle: "已探测工具（{{count}}）",
        toolsListEmpty: "该服务未返回工具定义。",
        toggleToolsLabel: "展开或收起 {{name}} 的 {{count}} 个已探测工具",
        untrustedHiddenSummary:
          "未授权 — 已隐藏参数与环境变量明细，点击「审查并授权」查看脱敏声明",
        staleDigestBadge: "文件已变更 · 需重审",
        nativeReadonlyBadge: "只读",
        transportLabel: {
          stdio: "本地命令 (stdio)",
          streamable_http: "Streamable HTTP",
          sse: "SSE",
        },
        sourceLabel: {
          user_pamu: "Pamu 用户级",
          workspace_declaration: "工作区 .mcp.json",
          provider_native: "Provider 原生",
        },
        statusLabel: {
          untrusted: "未授权",
          disabled: "已禁用",
          disconnected: "未连接",
          connecting: "连接中",
          connected: "已连接",
          failed: "失败",
        },
        conflictBadge: {
          deduped_identical: "已与原配去重",
          overriding_native: "已覆盖原配",
          coexists_with_native: "可能与原配并存",
          shadowed_by_user: "被用户级覆盖",
          shadowed_by_pamu: "被 Pamu 托管覆盖",
        },
        toggleAriaLabel: "启用或禁用外部 MCP {{name}}",
        diagnosticTriggerAria: "查看 {{name}} 的失败诊断详情",
        diagnosticTitle: "连接失败诊断",
        diagnosticStageLabel: "失败阶段",
        diagnosticErrorIdLabel: "Pamu 错误编号",
        diagnosticHintLabel: "排查建议",
        diagnosticMissingEnvLabel: "缺失环境变量",
        diagnosticStderrLabel: "脱敏报错 / stderr 片段",
        copyDiagnostic: "复制脱敏片段",
        copiedDiagnostic: "已复制",
        stageLabel: {
          config_validation: "配置校验",
          env_expansion: "环境变量展开",
          process_spawn: "子进程启动",
          transport_connect: "网络连接 / 鉴权",
          mcp_initialize: "MCP 协议握手",
          tools_list: "工具列表拉取",
          ping: "连接保活探测",
          tool_call: "工具调用执行",
        },
        failureHint: {
          command_not_found:
            "请确认本地命令已安装并在 PATH 中，或填写可执行文件绝对路径。",
          missing_credentials:
            "外部 MCP 引用的加密凭据在本地密钥库中缺失，请在设置中重新填写凭据。",
          missing_env_var:
            "请补充缺失的环境变量，或在服务配置中显式填写对应键值。",
          invalid_config: "请检查命令、URL 或请求头格式是否符合 MCP 规范。",
          timeout:
            "服务响应超时，请确认命令不会阻塞等待交互输入或远程端点网络畅通。",
          protocol_handshake_failed:
            "目标程序未返回合法 MCP initialize 响应，请检查启动参数或协议版本。",
          tools_list_failed:
            "握手成功但获取工具列表失败，请查看下方脱敏 stderr 排查服务内部异常。",
          network_unreachable:
            "无法连接到远程端点，请检查 URL、代理设置或本地服务端口。",
          http_unauthorized:
            "远程服务端拒绝鉴权（HTTP 401/403），请核对 Bearer Token 或自定义请求头。",
          process_exited:
            "本地 MCP 子进程提前退出，请查看下方脱敏 stderr 日志。",
          revoked: "该工作区外部 MCP 授权已撤销或被禁用，需重新授权启用。",
          internal_error:
            "内部路由或传输异常，可复制 Pamu 错误编号并导出诊断包排查。",
        },
        reviewDialog: {
          title: "审查并授权工作区外部 MCP",
          description:
            "以下内容已由后端完成脱敏（仅展示键名与路径结构，不包含任何环境变量明文值、请求头凭据或 URL 鉴权参数）。授权仅锚定当前文件 SHA-256 摘要，文件一旦修改将自动失效。",
          sourcePathLabel: "声明文件",
          digestLabel: "声明摘要",
          redactedJsonLabel: "脱敏声明预览",
          staleWarning:
            "检测到 .mcp.json 声明内容已相对上次授权发生变化，请重新核对后再决定是否放行。",
          approveSingle: "授权此项",
          approveAll: "全部授权（{{count}} 项）",
          revokeSingle: "撤销此项授权",
          revokeAll: "撤销工作区全部授权",
          close: "关闭",
        },
        importDialog: {
          title: "确认导入原生外部 MCP",
          description:
            "以只读方式将外部 Provider 配置导入 Pamu 托管清单；绝不会修改原始外部配置文件。",
          targetNameLabel: "导入后的服务名称",
          preservedEnvLabel: `保留的环境变量（含 \${env:VAR} 引用）`,
          preservedHeadersLabel: `保留的请求头（含 \${env:VAR} 引用）`,
          conflictTitle: "Pamu 中已存在同名外部 MCP「{{name}}」",
          conflictDescription:
            "可修改上方名称以避免冲突，或勾选下方选项显式覆盖现有配置。",
          overwriteCheckboxLabel: "明确覆盖现有 Pamu 配置「{{name}}」",
          useSuggestedName: "改用「{{name}}」",
          relationOverridesNative:
            "同名导入后，当前 Provider（{{source}}）支持按名称优先使用 Pamu 托管配置覆盖原配。",
          relationCoexistsWithNative:
            "同名导入后，Pamu 托管配置可能与原有配置（{{source}}）并存；如需去重可改名或在外部配置中手动调整。",
          relationShadowsWorkspace:
            "导入后，该用户级配置将优先于当前工作区 .mcp.json 中的同名声明生效。",
          redactedTitle: "检测到明文凭据，已脱敏留空",
          redactedDescription: `为防止明文泄露，以下字段已清空。可直接在此补填（加密存入 Pamu 密钥库）或改填 \${env:VAR} 引用，也可先留空导入后再编辑补填。`,
          redactedUrlOrArgsHint:
            "原始 URL 或启动参数中的敏感凭据已自动剥离，导入后如需认证请在编辑弹窗中核对。",
          secretFillPlaceholder: `补填凭据（加密入库）或输入 \${env:VAR}，留空可稍后补充`,
          confirmImportAction: "确认导入",
          confirmOverwriteAction: "确认覆盖并导入",
        },
        form: {
          nameLabel: "服务名称",
          namePlaceholder: "例如：github、postgres-readonly",
          enabledLabel: "启用该服务",
          transportLabel: "传输类型",
          commandLabel: "启动命令",
          commandPlaceholder: "例如：npx、uvx、node 或绝对路径",
          argsLabel: "参数列表（每行一个参数）",
          argsPlaceholder: "-y\n@modelcontextprotocol/server-filesystem\n.",
          cwdLabel: "工作目录（可选）",
          cwdPlaceholder: "留空默认使用当前线程工作目录",
          envLabel: "环境变量",
          addEnv: "添加环境变量",
          envKeyPlaceholder: "变量名（如 GITHUB_TOKEN）",
          envValuePlaceholder: "变量值或 \u0024{env:HOST_VAR}",
          urlLabel: "远程端点 URL",
          urlPlaceholder: "https://example.com/mcp",
          authLabel: "鉴权方式",
          authNone: "无鉴权",
          authBearer: "Bearer Token",
          authCustomHeaders: "自定义请求头",
          bearerTokenLabel: "Bearer Token",
          bearerPlaceholderNew:
            "输入 Bearer Token（存入实例凭据库，绝不写入 settings.json）",
          secretStoredPlaceholder: "已安全存储（留空保持不变）",
          secretReplaceAction: "替换",
          secretClearAction: "清除",
          secretKeepAction: "保持原值",
          secretClearedHint: "保存时将清除已存凭据",
          headersLabel: "自定义请求头",
          addHeader: "添加请求头",
          headerKeyPlaceholder: "Header 名称（如 X-API-Key）",
          headerValuePlaceholder: "Header 值",
          sensitiveToggle: "敏感凭据",
          save: "保存",
          create: "创建",
          cancel: "取消",
          validationNameRequired: "请填写服务名称。",
          validationCommandRequired: "请填写本地命令。",
          validationUrlRequired: "请填写合法的 http(s) 远程端点 URL。",
        },
        composer: {
          buttonLabel: "工作区扩展与外部 MCP",
          buttonLabelUntrusted: "工作区扩展（{{count}} 项待授权）",
          buttonLabelFailed: "工作区扩展（{{count}} 个外部 MCP 连接失败）",
          popoverTitle: "工作区扩展状态",
          rulesStat: "项目规则",
          skillsStat: "技能",
          mcpSectionTitle: "外部 MCP",
          mcpEmpty: "当前作用域未启用外部 MCP",
          untrustedNotice: "{{count}} 个工作区外部 MCP 待审查授权",
          dismissUntrusted: "忽略提醒",
          reviewNow: "去审查",
          revokeWorkspaceTrust: "撤销工作区授权",
          openMcpSettings: "管理外部 MCP",
          openRulesSettings: "查看规则与技能",
          piUnsupportedNotice: "Pi 1.0 暂不支持外部 MCP",
        },
        piUnsupportedTitle: "Pi 1.0 暂不支持外部 MCP",
        piUnsupportedDescription:
          "Pi 当前仅启用内置受控工具能力；以下外部 MCP 配置仅在使用支持外部 MCP 的 Provider 时生效。",
      },
      workspaceTrust: {
        title: "信任此工作区吗？",
        description:
          "将此本地目录作为工作区添加到 Pamu 后，您所选的智能体将可读取其中的文件，并在授予写入权限模式时修改文件或执行命令。",
        pathLabel: "完整物理路径",
        boundaryNote:
          "此确认仅作用于本次添加工作区，不会持久化工作区信任记录，也不会自动放行仓库内的 .mcp.json、项目钩子或任何工作区扩展。",
        cancel: "取消",
        confirm: "信任此工作区",
      },
    },
  },
  "en-US": {
    extensions: {
      groupTitle: "Extensions",
      navExternalMcp: "External MCP",
      navRulesAndSkills: "Rules & Skills",
      scopeUserGlobal: "User Global",
      scopeSelectorLabel: "Extension scope",
      providerSelectorLabel: "Provider instance",
      providerSelectorDefaultBadge: "Default",
      refresh: "Refresh",
      searchPlaceholder: "Search rules or skills...",
      searchLabel: "Search rules or skills",
      rulesAndSkillsTitle: "Rules & Skills",
      rulesAndSkillsDescription:
        "Read-only discovery of project rules and skills with source and effectiveness attribution. Pamu never injects rules into prompts; click any workspace entry to edit its original file.",
      summaryCounts: "Rules {{rules}} · Skills {{skills}}",
      diagnosticsBanner:
        "Discovery diagnostics: {{errors}} errors, {{warnings}} warnings",
      rulesSectionTitle: "Project Rules",
      rulesEmpty: "No project rule files found in this scope.",
      rulesTruncatedHint:
        "Workspace rule files exceeded the 32-file limit; remaining files were omitted.",
      rulePreviewTruncated: "Preview truncated (100 KiB limit)",
      skillsSectionTitle: "Skills",
      skillsEmpty: "No skills (SKILL.md) found in this scope.",
      skillsTruncatedHint:
        "Discovered skills exceeded the 128-item limit; remaining entries were omitted.",
      openInExternalApp: "Open original file in external editor",
      skillDisabledBadge: "Disabled",
      toggleUserSkillLabel:
        "Enable or disable user-global skill {{name}} in Pamu skill completion",
      toggleWorkspaceSkillLabel:
        "Enable or disable workspace skill {{name}} in Pamu skill completion",
      scopeBadge: {
        user_global: "User Global",
        repo_root: "Repo Root",
        subdirectory: "Subdirectory",
        local_uncommitted: "Local Override",
        workspace: "Workspace",
        provider_native: "Provider Native",
      },
      effectivenessBadge: {
        active: "Active",
        other_provider: "Other Providers",
        unreadable: "Unreadable",
      },
      shadowsUserGlobal: "Overrides user-global skill",
      shadowedByWorkspace: "Overridden by workspace skill",
      recognizedBy: "Recognized by: {{providers}}",
      composerSkillPopoverTitle: "Workspace Skills",
      composerSkillNoMatches: 'No skills matching "{{token}}"',
      composerSkillEmpty: "No skills available in this workspace",
      composerSkillKeyboardHint: "↑↓ Navigate · Enter / Tab Insert · Esc Close",
      mcpPlaceholderTitle: "External MCP",
      mcpPlaceholderDescription:
        "Manage user-level and workspace external MCP servers, redacted trust review, and connection diagnostics.",
      mcp: {
        title: "External MCP",
        description:
          "Manage user-level and workspace external MCP servers, inspect read-only provider native configurations and conflict resolution, and review, test, or diagnose servers in one place.",
        addServer: "Add External MCP",
        editServer: "Edit External MCP",
        cloneServer: "Clone",
        deleteServer: "Delete",
        deleteConfirmTitle: "Delete external MCP server?",
        deleteConfirmDescription:
          'This permanently removes "{{name}}" and its stored secrets, and immediately revokes its tools from active sessions.',
        searchPlaceholder: "Search external MCP servers...",
        searchLabel: "Search external MCP servers",
        sectionUserTitle: "Pamu User External MCP",
        sectionUserEmpty:
          'No user-level external MCP servers configured yet. Click "Add External MCP" to create one.',
        sectionWorkspaceTitle: "Workspace Discovered MCP (.mcp.json)",
        sectionWorkspaceEmpty:
          "No external MCP servers declared in .mcp.json for this workspace.",
        sectionWorkspaceGlobalHint:
          "Switch to a registered workspace to inspect its .mcp.json declarations and trust grants.",
        sectionNativeTitle: "Provider Native MCP (Read-only)",
        sectionNativeEmpty:
          "No native MCP servers discovered in provider configuration files.",
        importToPamu: "Import to Pamu",
        importSuccessNotice:
          'Imported "{{name}}" into Pamu external MCP servers',
        importOverwrittenNotice:
          'Updated "{{name}}" with native MCP configuration',
        importRedactedReminderNotice:
          'Imported "{{name}}". Redacted credentials remain blank and can be filled anytime via Edit.',
        workspaceTruncatedHint:
          "Workspace .mcp.json declarations exceeded the 64-entry limit; remaining entries were omitted.",
        worktreeSharedTrustBanner:
          "Managed worktree shares the same trust grants as its parent workspace. Approving or revoking applies across both.",
        nativeConfigNoticeTitle:
          "Protocol-limited native workspace configs (Read-only notice)",
        nativeConfigNoticeSubtitle:
          "The underlying protocol cannot programmatically block these workspace files. Pamu never auto-authorizes workspace MCP servers; review these files directly:",
        untrustedBannerTitle:
          "{{count}} workspace external MCP server(s) awaiting authorization",
        untrustedBannerStaleHint:
          "Some .mcp.json entries changed on disk and their prior trust grants were invalidated.",
        reviewAndAuthorize: "Review & Authorize",
        reviewAll: "Review All",
        revokeAll: "Revoke All Workspace Trust",
        revokeItem: "Revoke Trust",
        testConnection: "Test Connection",
        testingConnection: "Testing...",
        toolCount: "{{count}} tools",
        toolsListTitle: "Discovered tools ({{count}})",
        toolsListEmpty: "This server reported no tools.",
        toggleToolsLabel: "Toggle {{count}} discovered tools for {{name}}",
        untrustedHiddenSummary:
          'Untrusted — command arguments and environment details are hidden until you click "Review & Authorize".',
        staleDigestBadge: "Changed · Re-review required",
        nativeReadonlyBadge: "Read-only",
        transportLabel: {
          stdio: "Local Command (stdio)",
          streamable_http: "Streamable HTTP",
          sse: "SSE",
        },
        sourceLabel: {
          user_pamu: "Pamu User",
          workspace_declaration: "Workspace .mcp.json",
          provider_native: "Provider Native",
        },
        statusLabel: {
          untrusted: "Untrusted",
          disabled: "Disabled",
          disconnected: "Disconnected",
          connecting: "Connecting",
          connected: "Connected",
          failed: "Failed",
        },
        conflictBadge: {
          deduped_identical: "Deduped with Native",
          overriding_native: "Overrides Native",
          coexists_with_native: "May Coexist with Native",
          shadowed_by_user: "Shadowed by User",
          shadowed_by_pamu: "Shadowed by Pamu",
        },
        toggleAriaLabel: "Enable or disable external MCP {{name}}",
        diagnosticTriggerAria: "View failure diagnostics for {{name}}",
        diagnosticTitle: "Connection Failure Diagnostics",
        diagnosticStageLabel: "Failed stage",
        diagnosticErrorIdLabel: "Pamu Error ID",
        diagnosticHintLabel: "Troubleshooting",
        diagnosticMissingEnvLabel: "Missing environment variables",
        diagnosticStderrLabel: "Redacted error / stderr tail",
        copyDiagnostic: "Copy redacted tail",
        copiedDiagnostic: "Copied",
        stageLabel: {
          config_validation: "Config Validation",
          env_expansion: "Env Expansion",
          process_spawn: "Process Spawn",
          transport_connect: "Transport / Auth",
          mcp_initialize: "MCP Initialize",
          tools_list: "Tools List",
          ping: "Liveness Ping",
          tool_call: "Tool Call",
        },
        failureHint: {
          command_not_found:
            "Verify the command is installed and on PATH, or enter an absolute executable path.",
          missing_credentials:
            "Encrypted credentials referenced by this external MCP server are missing from the local secret store; re-enter them in Settings.",
          missing_env_var:
            "Provide the missing environment variables in your system environment or server configuration.",
          invalid_config:
            "Verify the command, endpoint URL, and header syntax match the MCP specification.",
          timeout:
            "The server timed out. Ensure it does not block on interactive prompts and that the endpoint is reachable.",
          protocol_handshake_failed:
            "The target did not return a valid MCP initialize response. Check its startup flags and protocol version.",
          tools_list_failed:
            "Handshake succeeded but tools/list failed. Inspect the redacted stderr tail below.",
          network_unreachable:
            "Cannot reach the remote endpoint. Check the URL, local port, or proxy settings.",
          http_unauthorized:
            "Remote endpoint rejected authentication (HTTP 401/403). Verify your Bearer token or custom headers.",
          process_exited:
            "The local MCP subprocess exited prematurely. Inspect the redacted stderr tail below.",
          revoked:
            "This workspace MCP server was revoked or disabled and requires re-authorization.",
          internal_error:
            "Internal router or transport error. Copy the Pamu Error ID or export a diagnostic bundle.",
        },
        reviewDialog: {
          title: "Review & Authorize Workspace External MCP",
          description:
            "All values below are redacted by the backend (keys and sanitized paths only — no plaintext env values, header secrets, or URL credentials). Grants are anchored to the current SHA-256 digest and auto-invalidate if .mcp.json changes.",
          sourcePathLabel: "Source file",
          digestLabel: "Declaration digest",
          redactedJsonLabel: "Redacted declaration preview",
          staleWarning:
            "This .mcp.json declaration changed since it was previously authorized. Re-verify before granting trust.",
          approveSingle: "Authorize Server",
          approveAll: "Authorize All ({{count}})",
          revokeSingle: "Revoke Trust",
          revokeAll: "Revoke All Workspace Trust",
          close: "Close",
        },
        importDialog: {
          title: "Import Native External MCP",
          description:
            "Imports this read-only provider configuration into Pamu's managed list. The original external config file is never modified.",
          targetNameLabel: "Imported server name",
          preservedEnvLabel: `Preserved environment variables (including \${env:VAR})`,
          preservedHeadersLabel: `Preserved headers (including \${env:VAR})`,
          conflictTitle:
            'An external MCP server named "{{name}}" already exists',
          conflictDescription:
            "Rename the server above to avoid a conflict, or explicitly opt in to overwrite the existing Pamu entry.",
          overwriteCheckboxLabel:
            'Explicitly overwrite existing Pamu server "{{name}}"',
          useSuggestedName: 'Use "{{name}}"',
          relationOverridesNative:
            "Importing with the same name overrides the native entry on {{source}}.",
          relationCoexistsWithNative:
            "Importing with the same name may coexist with the native entry in {{source}}. Rename here or adjust the external config manually if needed.",
          relationShadowsWorkspace:
            "This user-level entry will take precedence over the same-named workspace .mcp.json declaration.",
          redactedTitle: "Plaintext credentials detected and redacted",
          redactedDescription: `Literal secrets were cleared for safety. Fill them below (encrypted in Pamu's secret store), enter \${env:VAR}, or leave blank and fill later.`,
          redactedUrlOrArgsHint:
            "Embedded credentials in the original URL or command arguments were stripped. Review authentication in Edit after import if needed.",
          secretFillPlaceholder: `Enter secret (stored encrypted) or \${env:VAR}; leave blank for later`,
          confirmImportAction: "Confirm Import",
          confirmOverwriteAction: "Overwrite & Import",
        },
        form: {
          nameLabel: "Server Name",
          namePlaceholder: "e.g. github, postgres-readonly",
          enabledLabel: "Enable server",
          transportLabel: "Transport",
          commandLabel: "Command",
          commandPlaceholder: "e.g. npx, uvx, node, or absolute path",
          argsLabel: "Arguments (one per line)",
          argsPlaceholder: "-y\n@modelcontextprotocol/server-filesystem\n.",
          cwdLabel: "Working Directory (optional)",
          cwdPlaceholder: "Leave blank to use active session workspace",
          envLabel: "Environment Variables",
          addEnv: "Add Env Var",
          envKeyPlaceholder: "KEY (e.g. GITHUB_TOKEN)",
          envValuePlaceholder: "Value or \u0024{env:HOST_VAR}",
          urlLabel: "Remote Endpoint URL",
          urlPlaceholder: "https://example.com/mcp",
          authLabel: "Authentication",
          authNone: "None",
          authBearer: "Bearer Token",
          authCustomHeaders: "Custom Headers",
          bearerTokenLabel: "Bearer Token",
          bearerPlaceholderNew:
            "Enter Bearer token (stored in instance secret store, never in settings.json)",
          secretStoredPlaceholder: "Stored securely (leave blank to keep)",
          secretReplaceAction: "Replace",
          secretClearAction: "Clear",
          secretKeepAction: "Keep stored",
          secretClearedHint: "Stored secret will be cleared on save",
          headersLabel: "Custom Headers",
          addHeader: "Add Header",
          headerKeyPlaceholder: "Header name (e.g. X-API-Key)",
          headerValuePlaceholder: "Header value",
          sensitiveToggle: "Secret",
          save: "Save",
          create: "Create",
          cancel: "Cancel",
          validationNameRequired: "Please enter a server name.",
          validationCommandRequired: "Please enter a launch command.",
          validationUrlRequired: "Please enter a valid http(s) endpoint URL.",
        },
        composer: {
          buttonLabel: "Workspace extensions & external MCP",
          buttonLabelUntrusted:
            "Workspace extensions ({{count}} awaiting authorization)",
          buttonLabelFailed:
            "Workspace extensions ({{count}} external MCP failed)",
          popoverTitle: "Workspace Extensions",
          rulesStat: "Project Rules",
          skillsStat: "Skills",
          mcpSectionTitle: "External MCP",
          mcpEmpty: "No external MCP servers active in this scope",
          untrustedNotice: "{{count}} workspace MCP server(s) awaiting review",
          dismissUntrusted: "Dismiss",
          reviewNow: "Review",
          revokeWorkspaceTrust: "Revoke Workspace Trust",
          openMcpSettings: "Manage External MCP",
          openRulesSettings: "Rules & Skills",
          piUnsupportedNotice: "Pi 1.0 does not support external MCP",
        },
        piUnsupportedTitle: "Pi 1.0 does not support external MCP",
        piUnsupportedDescription:
          "Pi uses built-in controlled tools only in 1.0; these external MCP servers apply only to providers with MCP support.",
      },
      workspaceTrust: {
        title: "Trust this workspace?",
        description:
          "Adding this local directory as a workspace lets Pamu and your selected agents read files inside it, and edit files or run commands when you grant write permission modes.",
        pathLabel: "Full physical path",
        boundaryNote:
          "This confirmation applies only to adding the workspace now. It is never persisted and never authorizes repository .mcp.json servers, project hooks, or workspace extensions.",
        cancel: "Cancel",
        confirm: "Trust this workspace",
      },
    },
  },
});
