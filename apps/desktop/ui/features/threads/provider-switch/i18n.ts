/**
 * Bilingual locale bundle for same-thread provider switching and deterministic handoff UI.
 */

import { defineLocaleBundle } from "@/i18n/bundle";

export const providerSwitchLocale = defineLocaleBundle({
  "zh-CN": {
    providerSwitch: {
      switchProviderHeading: "切换 Provider 实例",
      switchProviderBack: "返回模型列表",
      switchBlockedActiveTurn: "当前存在活跃轮次或待处理交互，完成后才可切换",
      switchInstanceRepairCta: "切换 Provider 实例继续",
      stripTargetPending: "下一条消息将切换至 {{target}}",
      stripSameIdentityHint: "同原生会话无缝继续（无需搬运历史）",
      stripFullSummaryHint:
        "新建目标原生会话，自动携带 {{count}} 轮上下文（本地工作区文件保留）",
      stripFullSummaryOmittedHint:
        "新建目标原生会话，自动携带 {{count}} 轮上下文（裁剪 {{omitted}} 轮，本地工作区文件保留）",
      stripFreshStartHint:
        "新建目标原生会话，仅切 Provider 不携带历史对话（本地工作区文件保留）",
      stripLoadingPreview: "正在计算上下文交接预览…",
      stripCarryContextOn: "携带近期上下文",
      stripCarryContextOff: "仅切 Provider 不带历史",
      stripUndo: "撤销",
      pendingPreviewDivider: "待发送切换：{{from}} → {{to}}",
      pendingPreviewCarried: "将携带 {{count}} 轮上下文",
      pendingPreviewCarriedOmitted:
        "将携带 {{count}} 轮（省略 {{omitted}} 轮）",
      pendingPreviewFresh: "不携带历史上下文",
      pendingPreviewSameIdentity: "同原生会话无缝继续",
      dividerLabel: "已切换至 {{to}}",
      dividerRoute: "{{from}} → {{to}}",
      dividerStrategySameIdentity: "同原生会话继续",
      dividerStrategyFull: "摘要交接",
      dividerStrategyFresh: "全新上下文",
      dividerCarriedTurns: "携带 {{count}} 轮",
      dividerOmittedTurns: "省略 {{count}} 轮",
      dividerExpandLabel: "展开查看本次交接原文",
      dividerCollapseLabel: "收起交接原文",
      dividerLoadingText: "正在加载交接上下文原文…",
      dividerLoadError: "加载交接原文失败",
      dividerEmptyText: "本次切换未携带历史文本。",
    },
  },
  "en-US": {
    providerSwitch: {
      switchProviderHeading: "Switch Provider Instance",
      switchProviderBack: "Back to models",
      switchBlockedActiveTurn:
        "Finish the active turn or pending interaction before switching",
      switchInstanceRepairCta: "Switch provider instance to continue",
      stripTargetPending: "Next message will switch to {{target}}",
      stripSameIdentityHint:
        "Resumes the same native session seamlessly (no context copy needed)",
      stripFullSummaryHint:
        "Starts a new native session carrying {{count}} turn(s) of context (workspace files preserved)",
      stripFullSummaryOmittedHint:
        "Starts a new native session carrying {{count}} turn(s) ({{omitted}} omitted, workspace files preserved)",
      stripFreshStartHint:
        "Starts a fresh native session without chat history (workspace files preserved)",
      stripLoadingPreview: "Calculating context handoff preview…",
      stripCarryContextOn: "Carry recent context",
      stripCarryContextOff: "Switch without history",
      stripUndo: "Undo",
      pendingPreviewDivider: "Pending switch: {{from}} → {{to}}",
      pendingPreviewCarried: "Will carry {{count}} turn(s)",
      pendingPreviewCarriedOmitted:
        "Will carry {{count}} turn(s) ({{omitted}} omitted)",
      pendingPreviewFresh: "No chat history carried",
      pendingPreviewSameIdentity: "Same native session resume",
      dividerLabel: "Switched to {{to}}",
      dividerRoute: "{{from}} → {{to}}",
      dividerStrategySameIdentity: "Same session",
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
