/**
 * Bilingual copy for the composer, attachments, permission mode selector, and write-lease notices.
 * Owned alongside `features/composer` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const composerLocale = defineLocaleBundle({
  "zh-CN": {
    permission: {
      selectorLabel: "选择权限模式",
      modeReadOnlyTitle: "只读",
      modeReadOnlyDescription: "仅可读取与检索代码，禁止修改文件或执行命令",
      modeAskTitle: "变更前确认",
      modeAskDescription: "编辑文件与运行命令前均由你逐项审批",
      modeAutoEditTitle: "自动编辑",
      modeAutoEditDescription: "自动应用工作区内文件修改，执行命令仍需确认",
      modeFullAccessTitle: "完全访问",
      modeFullAccessDescription: "无需逐项确认，允许自动修改文件与执行命令",
      fullAccessDialogTitle: "启用「完全访问」权限模式？",
      fullAccessDialogDescription:
        "该模式允许当前对话的智能体直接修改文件与执行本地命令，无需逐项确认，仅建议在受版本控制且可信的本地工作区中使用。",
      fullAccessRiskWrites:
        "直接创建、编辑或删除本地文件，且不会在执行前弹窗确认。",
      fullAccessRiskCommands:
        "直接运行终端命令或脚本，可能产生不可逆的本地副作用。",
      fullAccessRiskScope:
        "仅对当前对话生效；同一目录内的并发修改仍会自动排队保护。",
      fullAccessAckCheckbox: "我已了解风险，允许当前对话自动修改文件并执行命令",
      fullAccessCancel: "取消",
      fullAccessConfirm: "确认启用完全访问",
      updateFailed: "更新当前对话权限模式失败，请重试。",
    },
    writeLease: {
      queuedTitle: "排队等待文件修改",
      queuedPosition: "第 {{position}} 位",
      queuedWaitingForNamed:
        "「{{holder}}」正在修改当前文件夹，完成后自动开始。",
      queuedWaitingGeneric:
        "当前文件夹有其他修改任务正在进行，完成后自动开始。",
      queuedWaitingCompactionTitle: "排队等待上下文压缩完成",
      queuedWaitingCompactionDescription:
        "当前对话正在压缩上下文，完成后将按顺序自动发送你的消息。",
      cancelQueuedAction: "取消排队",
    },
    attachments: {
      addAction: "添加附件",
      dropOverlayTitle: "松开以添加附件",
      dropOverlayHint: "单次最多 8 个文件，合计不超过 50 MB",
      stagingStatus: "正在添加…",
      stageFailedShort: "接入失败",
      removeAction: "移除 {{name}}",
      retryAction: "重试接入 {{name}}",
      countLimitExceeded: "单次提交最多可附带 8 个附件，请先移除多余文件。",
      sizeLimitExceeded:
        "单次提交附件合计体积超过 50 MB 上限，请移除部分附件后再发送。",
      pickFailed: "无法打开系统文件选择对话框，请重试。",
      pasteReadFailed: "无法读取剪贴板中的文件或图片，请重试。",
      warningInlineLimitLower:
        "{{provider}} 原生内联上限为 {{limit}}（低于 50 MB）；超出内联上限的附件将自动降级为本地路径传递。",
      warningOversizedInlineFallback:
        "当前附件超出 {{provider}} 原生内联上限（{{limit}}），超出部分将自动降级为本地路径传递。",
      warningPdfPathFallback:
        "{{provider}} 暂不支持 PDF 原生内联，PDF 附件将自动通过本地文件路径传递。",
      warningImagePathFallback:
        "{{provider}} 当前不支持图片原生内联，图片附件将自动通过本地文件路径传递。",
    },
    composer: {
      mentionPopoverTitle: "工作区文件与目录",
      mentionNoMatches: "未找到与「{{query}}」匹配的工作区文件",
      mentionEmptyWorkspace: "当前工作区暂无可引用的文件或目录",
      mentionSearchFailed: "检索工作区文件失败，请重试",
      mentionKeyboardHint: "↑↓ 选择 · Enter / Tab 插入 · Esc 关闭",
      refIssueMissing: "文件已删除或移动",
      refIssueOutOfWorkspace: "超出工作区边界",
      refIssueUnreadable: "目标不可读",
      removeInvalidReference: "移除无效引用 {{label}}",
      invalidReferencesBlocked:
        "包含 {{count}} 项无效的工作区引用，请先点击红色令牌上的移除按钮或恢复原文件后再发送。",
      modelPickerTriggerLabel: "选择模型与思考强度",
      modelPickerDefaultTrigger: "默认模型",
      modelPickerHeading: "模型",
      modelPickerSearchPlaceholder: "搜索模型…",
      modelPickerClearSearch: "清空模型搜索",
      modelPickerRefresh: "刷新模型目录",
      modelPickerManageProvider: "打开智能体设置",
      modelPickerDefaultTitle: "默认模型",
      modelPickerDefaultDescription: "使用该智能体的默认设置",
      modelPickerVisionBadge: "视觉",
      modelPickerLoading: "正在拉取模型目录…",
      modelPickerEmptySearch: "未找到匹配的模型",
      modelPickerErrorFallback: "拉取模型目录失败，仍可使用默认配置或缓存模型",
      modelPickerRetry: "重试",
      modelPickerUpdateFailed: "更新当前对话模型设置失败，请重试。",
      effortHeading: "思考强度",
      effortLevelLow: "低",
      effortLevelMedium: "中",
      effortLevelHigh: "高",
      effortLevelXhigh: "极高",
      effortLevelMax: "最高",
      slashPopoverTitle: "斜杠命令",
      slashEmpty: "没有匹配的斜杠命令",
      slashNoMatches: "未找到与「/{{query}}」匹配的斜杠命令",
      slashKeyboardHint: "↑↓ 选择 · Enter / Tab 插入或执行 · Esc 关闭",
      slashBadgeNative: "原生",
      slashBadgeLocal: "本地快捷",
      slashLocalModelDescription: "打开模型与思考强度选择器",
      slashLocalModeDescription: "打开权限模式选择器",
      slashCompactDescription: "压缩当前对话上下文",
      slashCompactArgumentHint: "[自定义指令]",
      contextUsageLabel: "上下文用量与压缩",
      contextUsageTitle: "上下文用量",
      contextUsageTokensOnly: "已使用 {{used}} tokens",
      contextUsageTokensRatio: "{{used}} / {{max}} tokens（{{percent}}%）",
      contextUsagePendingBadge: "待刷新",
      contextUsagePendingHint: "压缩完成后，最新上下文用量将在下次回复后更新。",
      contextCompactAction: "压缩上下文",
      contextCompactQueueAction: "排队压缩上下文",
      contextCompactRunningAction: "正在压缩上下文…",
      contextCompactQueuedAction: "已排队等待压缩",
      contextCompactEmptyHint: "至少完成一次回复后即可压缩上下文。",
      contextCompactQueuedHint: "当前任务结束后将自动执行上下文压缩。",
      contextCompactRunningHint: "上下文压缩进行中，可随时取消。",
      contextCompactCancelAction: "取消压缩",
      contextCompactButtonLabel: "压缩当前对话上下文",
      contextCompactAttachmentsBlocked:
        "执行 /compact 压缩上下文时不能携带附件，请先移除附件后再重试。",
      contextCompactEmptyBlocked: "当前对话尚无已完成回复，无需压缩上下文。",
      contextCompactUnsupported: "当前智能体不支持上下文压缩。",
      contextCompactReminderMessage:
        "当前对话上下文已占用 {{percent}}%（{{used}} / {{max}}），建议压缩上下文以保持响应稳定。",
      contextCompactReminderAction: "一键压缩上下文",
      plusMenuLabel: "添加附件或插入快捷引用",
      plusAddAttachments: "添加附件",
      plusInsertMention: "插入 @ 工作区引用",
      plusInsertSlash: "插入 / 斜杠命令",
      plusHintMention: "工作区引用",
      plusHintSkill: "技能",
      plusHintSlash: "斜杠命令",
    },
  },
  "en-US": {
    permission: {
      selectorLabel: "Select permission mode",
      modeReadOnlyTitle: "Read-only",
      modeReadOnlyDescription:
        "Read and search only; blocks file writes and commands",
      modeAskTitle: "Ask before edits",
      modeAskDescription: "Prompt before editing files or running commands",
      modeAutoEditTitle: "Auto-edit",
      modeAutoEditDescription:
        "Auto-approve workspace edits; still prompt for commands",
      modeFullAccessTitle: "Full access",
      modeFullAccessDescription:
        "Auto-approve file writes and command execution",
      fullAccessDialogTitle: "Enable Full access mode?",
      fullAccessDialogDescription:
        "This lets the agent modify files and run local commands in this chat without asking first. Use only in trusted, version-controlled workspaces.",
      fullAccessRiskWrites:
        "Creates, edits, or deletes local files without asking for approval.",
      fullAccessRiskCommands:
        "Executes terminal commands and scripts that may have irreversible local effects.",
      fullAccessRiskScope:
        "Applies only to this chat; concurrent edits in the same folder are automatically queued.",
      fullAccessAckCheckbox:
        "I understand the risks and allow automatic file edits and command execution in this chat",
      fullAccessCancel: "Cancel",
      fullAccessConfirm: "Enable Full access",
      updateFailed: "Could not update chat permission mode. Please try again.",
    },
    writeLease: {
      queuedTitle: "Waiting for file edits",
      queuedPosition: "#{{position}} in queue",
      queuedWaitingForNamed:
        '"{{holder}}" is editing this folder — your task will start automatically next.',
      queuedWaitingGeneric:
        "Another task is editing this folder — yours will start automatically next.",
      queuedWaitingCompactionTitle: "Waiting for context compaction",
      queuedWaitingCompactionDescription:
        "Context compaction is running on this chat. Your message will be sent automatically once it finishes.",
      cancelQueuedAction: "Cancel queue",
    },
    attachments: {
      addAction: "Add attachments",
      dropOverlayTitle: "Drop files to attach",
      dropOverlayHint: "Up to 8 files and 50 MB total per message",
      stagingStatus: "Adding…",
      stageFailedShort: "Failed",
      removeAction: "Remove {{name}}",
      retryAction: "Retry {{name}}",
      countLimitExceeded:
        "You can attach up to 8 files per message. Remove extra items before sending.",
      sizeLimitExceeded:
        "Total attachment size exceeds the 50 MB per-message limit. Remove items before sending.",
      pickFailed: "Could not open the native file picker. Please try again.",
      pasteReadFailed:
        "Could not read the pasted file or image from the clipboard.",
      warningInlineLimitLower:
        "{{provider}} supports native inline uploads up to {{limit}} (below 50 MB); larger items fall back to local file paths.",
      warningOversizedInlineFallback:
        "Attachments exceed {{provider}}'s native inline cap ({{limit}}); over-cap items will be passed as local file paths.",
      warningPdfPathFallback:
        "{{provider}} does not support native inline PDFs; PDF files will be passed via local file path.",
      warningImagePathFallback:
        "{{provider}} does not support native inline images; image files will be passed via local file path.",
    },
    composer: {
      mentionPopoverTitle: "Workspace files & folders",
      mentionNoMatches: 'No workspace files matching "{{query}}"',
      mentionEmptyWorkspace:
        "No referenceable files or folders in this workspace",
      mentionSearchFailed: "Failed to search workspace files",
      mentionKeyboardHint: "↑↓ Navigate · Enter / Tab Insert · Esc Dismiss",
      refIssueMissing: "Missing or moved",
      refIssueOutOfWorkspace: "Outside workspace",
      refIssueUnreadable: "Unreadable",
      removeInvalidReference: "Remove invalid reference {{label}}",
      invalidReferencesBlocked:
        "{{count}} workspace reference(s) are invalid. Remove the red token(s) or restore the file(s) before sending.",
      modelPickerTriggerLabel: "Select model and reasoning effort",
      modelPickerDefaultTrigger: "Default model",
      modelPickerHeading: "Model",
      modelPickerSearchPlaceholder: "Search models…",
      modelPickerClearSearch: "Clear model search",
      modelPickerRefresh: "Refresh model catalog",
      modelPickerManageProvider: "Open agent settings",
      modelPickerDefaultTitle: "Default model",
      modelPickerDefaultDescription: "Use this agent's default setting",
      modelPickerVisionBadge: "Vision",
      modelPickerLoading: "Loading model catalog…",
      modelPickerEmptySearch: "No matching models",
      modelPickerErrorFallback:
        "Failed to refresh model catalog; default config and cached models remain available",
      modelPickerRetry: "Retry",
      modelPickerUpdateFailed:
        "Could not update chat model settings. Please try again.",
      effortHeading: "Reasoning effort",
      effortLevelLow: "Low",
      effortLevelMedium: "Medium",
      effortLevelHigh: "High",
      effortLevelXhigh: "Extra high",
      effortLevelMax: "Max",
      slashPopoverTitle: "Slash commands",
      slashEmpty: "No matching slash commands",
      slashNoMatches: 'No slash commands matching "/{{query}}"',
      slashKeyboardHint: "↑↓ Navigate · Enter / Tab Apply · Esc Dismiss",
      slashBadgeNative: "Native",
      slashBadgeLocal: "Local",
      slashLocalModelDescription: "Open model & reasoning picker",
      slashLocalModeDescription: "Open permission mode selector",
      slashCompactDescription: "Compact current chat context",
      slashCompactArgumentHint: "[instructions]",
      contextUsageLabel: "Context usage & compaction",
      contextUsageTitle: "Context usage",
      contextUsageTokensOnly: "{{used}} tokens used",
      contextUsageTokensRatio: "{{used}} / {{max}} tokens ({{percent}}%)",
      contextUsagePendingBadge: "Pending",
      contextUsagePendingHint:
        "Updated context usage will appear after the next reply.",
      contextCompactAction: "Compact context",
      contextCompactQueueAction: "Queue compaction",
      contextCompactRunningAction: "Compacting context…",
      contextCompactQueuedAction: "Compaction queued",
      contextCompactEmptyHint: "Complete at least one reply before compacting.",
      contextCompactQueuedHint:
        "Context compaction will start automatically once the current reply finishes.",
      contextCompactRunningHint:
        "Context compaction is running. You can cancel it at any time.",
      contextCompactCancelAction: "Cancel compaction",
      contextCompactButtonLabel: "Compact chat context",
      contextCompactAttachmentsBlocked:
        "Remove attachments before running /compact.",
      contextCompactEmptyBlocked:
        "This chat has no completed replies to compact yet.",
      contextCompactUnsupported:
        "This agent does not support context compaction.",
      contextCompactReminderMessage:
        "Context usage has reached {{percent}}% ({{used}} / {{max}}). Consider compacting to keep responses steady.",
      contextCompactReminderAction: "Compact now",
      plusMenuLabel: "Add attachments or insert trigger",
      plusAddAttachments: "Add attachments",
      plusInsertMention: "Insert @ workspace reference",
      plusInsertSlash: "Insert / slash command",
      plusHintMention: "Context",
      plusHintSkill: "Skills",
      plusHintSlash: "Commands",
    },
  },
});
