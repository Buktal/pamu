/**
 * Bilingual copy for External MCP smart paste, secret-safe Form/JSON switching,
 * and actionable failure advice controls.
 * Owned alongside `features/extensions/mcp` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const externalMcpLocale = defineLocaleBundle({
  "zh-CN": {
    externalMcp: {
      form: {
        modeJson: "JSON / 智能粘贴",
        smartPasteLabel: "粘贴配置、命令或链接",
        smartPasteHint: `支持 JSON、claude mcp add、claude mcp add-json、codex mcp add、远程链接与启动命令；明文凭据自动加密保存，\${env:VAR} 引用原样保留。`,
        editJsonLabel: "JSON 配置（密文已掩码）",
        editJsonHint:
          "已保存的密钥以掩码显示，保留原键名即可维持不变；修改或新增键时请直接填写新值。",
        fillFormAction: "填入表单",
        maskedSecretNotice:
          "密文掩码受保护：保留原键不变，重命名或新建掩码键将被拦截。",
        validationJsonUnknownMaskedEnv:
          "服务「{{name}}」中的环境变量「{{env}}」使用了未知掩码值，请保留原变量名或填写新值。",
        validationJsonUnknownMaskedHeader:
          "服务「{{name}}」中的请求头「{{header}}」使用了未知掩码值，请保留原请求头名或填写新值。",
        validationJsonSingleServerRequired:
          "编辑模式下仅支持单个 MCP 服务配置，请只保留一项。",
        validationJsonSseOAuthUnsupported:
          "服务「{{name}}」为传统 SSE 传输，账号登录 (OAuth) 仅支持 Streamable HTTP。",
        authOAuth: "账号登录 (OAuth)",
        oauthClientIdLabel: "客户端 ID（可选）",
        oauthClientIdPlaceholder: "默认自动发现与注册",
        oauthClientSecretLabel: "客户端密钥（可选）",
        oauthClientSecretPlaceholder: "仅预注册机密客户端需要",
        oauthScopesLabel: "权限范围（可选）",
        oauthScopesPlaceholder: "空格分隔，例如 read write",
      },
      oauth: {
        signIn: "登录",
        signInAgain: "重新登录",
        signingIn: "登录中…",
        cancelSignIn: "取消登录",
        signOut: "退出登录",
        signInSuccess: "已完成「{{name}}」账号登录",
        signOutSuccess: "已退出「{{name}}」账号登录",
      },
      diagnostic: {
        viewAdvice: "排查建议",
        editSettingsAction: "编辑配置",
        retryTestAction: "重新测试",
        retryingTestAction: "测试中…",
        copyDetailsAction: "复制脱敏详情",
        copiedDetailsAction: "已复制",
      },
    },
  },
  "en-US": {
    externalMcp: {
      form: {
        modeJson: "JSON / Smart paste",
        smartPasteLabel: "Paste JSON, command, or URL",
        smartPasteHint: `Supports JSON, claude mcp add, claude mcp add-json, codex mcp add, remote URLs, and launch commands. Literal credentials are saved encrypted while \${env:VAR} references stay plaintext.`,
        editJsonLabel: "JSON config (secrets masked)",
        editJsonHint:
          "Saved credentials are masked. Keep existing keys unchanged to preserve them, or enter a new value when renaming or adding a key.",
        fillFormAction: "Fill form",
        maskedSecretNotice:
          "Masked secrets are protected: keep original keys to preserve them, or replace with a real value.",
        validationJsonUnknownMaskedEnv:
          'Environment variable "{{env}}" in server "{{name}}" uses an unknown masked placeholder. Keep the original key or enter a real value.',
        validationJsonUnknownMaskedHeader:
          'HTTP header "{{header}}" in server "{{name}}" uses an unknown masked placeholder. Keep the original header name or enter a real value.',
        validationJsonSingleServerRequired:
          "Edit mode supports only a single MCP server entry.",
        validationJsonSseOAuthUnsupported:
          'Server "{{name}}" uses legacy SSE transport; Account sign-in (OAuth) is supported only for Streamable HTTP.',
        authOAuth: "Account sign-in (OAuth)",
        oauthClientIdLabel: "Client ID (optional)",
        oauthClientIdPlaceholder: "Auto-discovered by default",
        oauthClientSecretLabel: "Client secret (optional)",
        oauthClientSecretPlaceholder: "Only required for confidential clients",
        oauthScopesLabel: "Scopes (optional)",
        oauthScopesPlaceholder: "Space-separated, e.g. read write",
      },
      oauth: {
        signIn: "Sign in",
        signInAgain: "Sign in again",
        signingIn: "Signing in…",
        cancelSignIn: "Cancel sign-in",
        signOut: "Sign out",
        signInSuccess: 'Signed in to "{{name}}"',
        signOutSuccess: 'Signed out of "{{name}}"',
      },
      diagnostic: {
        viewAdvice: "Fix advice",
        editSettingsAction: "Edit settings",
        retryTestAction: "Retry test",
        retryingTestAction: "Testing…",
        copyDetailsAction: "Copy diagnostic details",
        copiedDetailsAction: "Copied",
      },
    },
  },
});
