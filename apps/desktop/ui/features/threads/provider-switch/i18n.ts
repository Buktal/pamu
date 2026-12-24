/**
 * Bilingual locale bundle for same-thread provider switching and deterministic handoff UI.
 */

import { defineLocaleBundle } from "@/i18n/bundle";

export const providerSwitchLocale = defineLocaleBundle({
  "zh-CN": {
    providerSwitch: {
      switchProviderHeading: "切换智能体",
      switchProviderBack: "返回模型列表",
      switchBlockedActiveTurn: "请等待当前回复或待处理确认结束后再切换",
      switchInstanceRepairCta: "切换智能体继续",
      stripTargetPending: "下一条消息将切换至 {{target}}",
      stripSameIdentityHint: "沿用同一外部对话继续（无需搬运历史）",
      stripFullSummaryHint:
        "新建外部对话并携带 {{count}} 条近期上下文（本地工作区文件保留）",
      stripFullSummaryOmittedHint:
        "新建外部对话并携带 {{count}} 条上下文（省略 {{omitted}} 条，本地工作区文件保留）",
      stripFreshStartHint:
        "新建外部对话，仅切换智能体不携带历史对话（本地工作区文件保留）",
      stripLoadingPreview: "正在计算上下文交接预览…",
      stripCarryContextOn: "携带近期上下文",
      stripCarryContextOff: "仅切换不带历史",
      stripUndo: "撤销",
      pendingPreviewDivider: "待发送切换：{{from}} → {{to}}",
      pendingPreviewCarried: "将携带 {{count}} 条上下文",
      pendingPreviewCarriedOmitted:
        "将携带 {{count}} 条（省略 {{omitted}} 条）",
      pendingPreviewFresh: "不携带历史上下文",
      pendingPreviewSameIdentity: "沿用同一外部对话继续",
      dividerLabel: "已切换至 {{to}}",
      dividerRoute: "{{from}} → {{to}}",
      dividerStrategySameIdentity: "同外部对话继续",
      dividerStrategyFull: "摘要交接",
      dividerStrategyFresh: "全新上下文",
      dividerCarriedTurns: "携带 {{count}} 条",
      dividerOmittedTurns: "省略 {{count}} 条",
      dividerExpandLabel: "展开查看本次交接原文",
      dividerCollapseLabel: "收起交接原文",
      dividerLoadingText: "正在加载交接上下文原文…",
      dividerLoadError: "加载交接原文失败",
      dividerEmptyText: "本次切换未携带历史文本。",
    },
  },
  "en-US": {
    providerSwitch: {
      switchProviderHeading: "Switch Agent",
      switchProviderBack: "Back to models",
      switchBlockedActiveTurn:
        "Finish the active reply or pending prompt before switching",
      switchInstanceRepairCta: "Switch agent to continue",
      stripTargetPending: "Next message will switch to {{target}}",
      stripSameIdentityHint:
        "Resumes the same external chat seamlessly (no context copy needed)",
      stripFullSummaryHint:
        "Starts a new external chat carrying {{count}} reply(s) of context (workspace files preserved)",
      stripFullSummaryOmittedHint:
        "Starts a new external chat carrying {{count}} reply(s) ({{omitted}} omitted, workspace files preserved)",
      stripFreshStartHint:
        "Starts a fresh external chat without history (workspace files preserved)",
      stripLoadingPreview: "Calculating context handoff preview…",
      stripCarryContextOn: "Carry recent context",
      stripCarryContextOff: "Switch without history",
      stripUndo: "Undo",
      pendingPreviewDivider: "Pending switch: {{from}} → {{to}}",
      pendingPreviewCarried: "Will carry {{count}} reply(s)",
      pendingPreviewCarriedOmitted:
        "Will carry {{count}} reply(s) ({{omitted}} omitted)",
      pendingPreviewFresh: "No chat history carried",
      pendingPreviewSameIdentity: "Same external chat resume",
      dividerLabel: "Switched to {{to}}",
      dividerRoute: "{{from}} → {{to}}",
      dividerStrategySameIdentity: "Same chat",
      dividerStrategyFull: "Context handoff",
      dividerStrategyFresh: "Fresh start",
      dividerCarriedTurns: "{{count}} carried",
      dividerOmittedTurns: "{{count}} omitted",
      dividerExpandLabel: "Inspect verbatim handoff context",
      dividerCollapseLabel: "Hide handoff context",
      dividerLoadingText: "Loading verbatim handoff context…",
      dividerLoadError: "Failed to load handoff context",
      dividerEmptyText: "No historical text was carried for this switch.",
    },
  },
});
