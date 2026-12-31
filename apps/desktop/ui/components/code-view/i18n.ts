/**
 * Bilingual locale bundle (`diffComments`) owned by the `code-view` diff review widgets.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const diffCommentsLocale = defineLocaleBundle({
  "zh-CN": {
    diffComments: {
      addCommentTitle: "添加行内评审意见",
      editCommentTitle: "编辑评审意见",
      placeholder: "输入对该行代码的修改建议或疑问...",
      save: "保存",
      cancel: "取消",
      edit: "编辑",
      delete: "删除",
      outdatedBadge: "已过时",
      outdatedHint: "对应代码行在差异刷新后已变动",
      sideAdditions: "新增",
      sideDeletions: "删除",
      clearAll: "清空",
      sendComments: "发送 {{count}} 条评审意见",
      sendingComments: "正在发送...",
      pendingSummary: "{{count}} 条待发送评审意见",
      pendingFilesSuffix: " · {{files}} 个文件",
      outdatedCountSuffix: " · {{count}} 条已过时",
      reviewTurnHeader: "请根据以下差异行内评审意见进行修改或回复：",
      queuedToHomeNotice: "已将 {{count}} 条评审意见加入首页输入框",
      truncatedHomeNotice:
        "已将 {{queued}} 条评审意见加入首页输入框，另有 {{omitted}} 条超出上限并保留待发",
      sentReviewNotice: "已发送 {{count}} 条评审意见",
      truncatedReviewNotice:
        "已提交 {{sent}} 条评审意见，另有 {{omitted}} 条超出单次上限并保留待发",
      errorEmptyComment: "评审意见不能为空",
      errorCommentTooLong: "单条评审意见超出长度上限（{{max}} 字符）",
      errorCountLimit: "单次最多保留 {{max}} 条待发送评审意见",
      errorTotalLimit: "待发送评审意见总长度已达上限，请先发送或精简内容",
      errorSubmitFailed: "发送评审意见失败",
      errorThreadReadOnly: "当前对话为只读状态，无法发送评审意见",
      fileCommentCountAria: "{{count}} 条待发送评审意见",
    },
  },
  "en-US": {
    diffComments: {
      addCommentTitle: "Add inline review comment",
      editCommentTitle: "Edit review comment",
      placeholder: "Write feedback or a question for these lines...",
      save: "Save",
      cancel: "Cancel",
      edit: "Edit",
      delete: "Delete",
      outdatedBadge: "Outdated",
      outdatedHint: "Target lines changed after the diff refreshed",
      sideAdditions: "Added",
      sideDeletions: "Removed",
      clearAll: "Clear",
      sendComments: "Send {{count}} review comments",
      sendingComments: "Sending...",
      pendingSummary: "{{count}} pending review comments",
      pendingFilesSuffix: " · {{files}} files",
      outdatedCountSuffix: " · {{count}} outdated",
      reviewTurnHeader:
        "Please address the following inline diff review comments:",
      queuedToHomeNotice:
        "Queued {{count}} review comments in the Home composer",
      truncatedHomeNotice:
        "Queued {{queued}} review comments in the Home composer; {{omitted}} exceeded the limit and remain pending",
      sentReviewNotice: "Sent {{count}} review comments",
      truncatedReviewNotice:
        "Sent {{sent}} review comments; {{omitted}} exceeded the per-message limit and remain pending",
      errorEmptyComment: "Review comment cannot be empty",
      errorCommentTooLong: "Comment exceeds the maximum length ({{max}} chars)",
      errorCountLimit:
        "You can keep up to {{max}} pending review comments at once",
      errorTotalLimit:
        "Pending review comments reached the total payload limit",
      errorSubmitFailed: "Failed to submit review comments",
      errorThreadReadOnly:
        "Active chat is read-only and cannot accept review comments",
      fileCommentCountAria: "{{count}} pending review comments",
    },
  },
});
