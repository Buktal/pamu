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
      quotaRemainingCompact: "剩 {{percent}}%",
      quotaResetCompact: "{{countdown}} 后重置",
      highQuotaSwitchHint:
        "当前账号 {{window}} 额度已用 {{percent}}%，可切换其他账号",
      highQuotaSoloHint: "当前账号 {{window}} 额度已用 {{percent}}%",
      stripTargetPending: "下一条消息将切换至 {{target}}",
      stripSameIdentityHint: "直接继续当前对话",
      stripDeltaResumeHint: "恢复原对话并同步 {{count}} 次新回复",
      stripDeltaResumeDirectHint: "直接恢复先前对话",
      stripDeltaResumeOmittedHint:
        "恢复原对话并同步 {{count}} 次新回复（省略 {{omitted}} 次）",
      stripFullSummaryHint: "携带最近 {{count}} 次回复",
      stripFullSummaryOmittedHint:
        "携带最近 {{count}} 次回复（省略 {{omitted}} 次）",
      stripFreshStartHint: "全新开始，不带历史",
      stripLoadingPreview: "正在准备上下文…",
      stripCarryContextOn: "已携带历史",
      stripCarryContextOff: "未带历史",
      stripUndo: "撤销",
      pendingPreviewDivider: "待发送切换：{{from}} → {{to}}",
      pendingPreviewCarried: "将携带 {{count}} 条上下文",
      pendingPreviewCarriedOmitted:
        "将携带 {{count}} 条（省略 {{omitted}} 条）",
      pendingPreviewFresh: "不携带历史上下文",
      pendingPreviewSameIdentity: "沿用同一外部对话继续",
      dividerLabel: "已切换至 {{to}}",
      dividerRoute: "{{from}} → {{to}}",
      dividerStrategySameIdentity: "当前对话",
      dividerStrategyDeltaResume: "恢复并同步",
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
      quotaRemainingCompact: "{{percent}}% left",
      quotaResetCompact: "Resets in {{countdown}}",
      highQuotaSwitchHint:
        "{{window}} quota at {{percent}}% — consider switching account",
      highQuotaSoloHint: "{{window}} quota at {{percent}}%",
      stripTargetPending: "Next message will switch to {{target}}",
      stripSameIdentityHint: "Continues current chat seamlessly",
      stripDeltaResumeHint: "Resumes earlier chat and syncs {{count}} new",
      stripDeltaResumeDirectHint: "Resumes earlier chat directly",
      stripDeltaResumeOmittedHint:
        "Resumes earlier chat ({{count}} synced, {{omitted}} omitted)",
      stripFullSummaryHint: "Carries {{count}} recent",
      stripFullSummaryOmittedHint:
        "Carries {{count}} recent ({{omitted}} omitted)",
      stripFreshStartHint: "Starts fresh without history",
      stripLoadingPreview: "Preparing context…",
      stripCarryContextOn: "History on",
      stripCarryContextOff: "History off",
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
      dividerStrategyDeltaResume: "Resumed & synced",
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
