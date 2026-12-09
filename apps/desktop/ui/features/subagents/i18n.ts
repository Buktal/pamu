/**
 * Bilingual localization bundle for native read-only Subagent projection UI
 * (parent timeline summary rows, active composer capsule, right side-pane tabs, and origin badges).
 */

import { defineLocaleBundle } from "@/i18n/bundle";

export const subagentsLocale = defineLocaleBundle({
  "zh-CN": {
    subagents: {
      sidePaneTab: "子 Agent",
      activeCapsule: "活跃中 {{count}}",
      recentCapsule: "子 Agent {{count}}",
      popoverTitle: "子 Agent",
      popoverEmpty: "当前会话暂无子 Agent",
      stopAction: "停止",
      stoppingAction: "停止中…",
      elapsedSeconds: "已运行 {{seconds}} 秒",
      elapsedMinutes: "已运行 {{minutes}} 分 {{seconds}} 秒",
      statusPending: "排队中",
      statusRunning: "运行中",
      statusWaiting: "等待审批",
      statusIdle: "空闲可复用",
      statusCompleted: "已完成",
      statusFailed: "失败",
      statusCancelled: "已取消",
      statusInterrupted: "已中断",
      originBadge: "来自子 Agent：{{name}}",
      lightweightNoStreamHint:
        "该 Provider 仅提供轻量状态摘要，不包含独立子轨迹流。",
      promptLabel: "任务指令",
      openInSidePane: "在右侧面板查看详情",
      closeTab: "关闭标签",
      emptySidePaneTitle: "暂无打开的子 Agent",
      emptySidePaneDescription:
        "点击对话流中的子 Agent 行或输入框上方的活跃胶囊以查看只读执行轨迹。",
      loadingDetail: "正在加载子 Agent 轨迹…",
      loadErrorTitle: "无法加载子 Agent 详情",
      retryLoad: "重试",
      detailsPrunedNotice:
        "该历史子 Agent 的过程轨迹已按单会话容量上限裁剪，仅保留摘要记录。",
      itemsTruncatedNotice:
        "该子 Agent 的早期过程项已按上限截断，以下展示保留的最近轨迹。",
      noTraceItems: "暂无详细轨迹记录。",
      workingFooter: "处理中…",
      reasoningLabel: "思考过程",
      planLabel: "执行计划",
      failureLabel: "执行失败",
      toolFallbackLabel: "工具调用",
      toolStatusRunning: "运行中",
      toolStatusCompleted: "已完成",
      toolStatusFailed: "失败",
      outputTruncatedHint: "输出已按 64 KiB 上限截断",
    },
  },
  "en-US": {
    subagents: {
      sidePaneTab: "Subagents",
      activeCapsule: "Active {{count}}",
      recentCapsule: "Subagents {{count}}",
      popoverTitle: "Subagents",
      popoverEmpty: "No subagents in this thread",
      stopAction: "Stop",
      stoppingAction: "Stopping…",
      elapsedSeconds: "Running {{seconds}}s",
      elapsedMinutes: "Running {{minutes}}m {{seconds}}s",
      statusPending: "Pending",
      statusRunning: "Running",
      statusWaiting: "Waiting",
      statusIdle: "Idle",
      statusCompleted: "Completed",
      statusFailed: "Failed",
      statusCancelled: "Cancelled",
      statusInterrupted: "Interrupted",
      originBadge: "From subagent: {{name}}",
      lightweightNoStreamHint:
        "This provider reports lightweight status summaries without a separate child trace stream.",
      promptLabel: "Task Prompt",
      openInSidePane: "Inspect in side pane",
      closeTab: "Close tab",
      emptySidePaneTitle: "No Subagent Selected",
      emptySidePaneDescription:
        "Click a subagent row in the timeline or the active capsule above the composer to view its read-only trace.",
      loadingDetail: "Loading subagent trace…",
      loadErrorTitle: "Failed to load subagent details",
      retryLoad: "Retry",
      detailsPrunedNotice:
        "Detailed trace items for this historical subagent were pruned at the per-thread capacity limit.",
      itemsTruncatedNotice:
        "Earlier trace entries were trimmed at the per-subagent item limit.",
      noTraceItems: "No trace entries recorded yet.",
      workingFooter: "Working…",
      reasoningLabel: "Reasoning",
      planLabel: "Execution Plan",
      failureLabel: "Failure",
      toolFallbackLabel: "Tool",
      toolStatusRunning: "Running",
      toolStatusCompleted: "Completed",
      toolStatusFailed: "Failed",
      outputTruncatedHint: "Output truncated at 64 KiB cap",
    },
  },
});
