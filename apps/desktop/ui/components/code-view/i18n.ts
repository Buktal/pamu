/**
 * Bilingual locale bundle (`diffComments`) owned by the `code-view` inline comment widgets.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const diffCommentsLocale = defineLocaleBundle({
  "zh-CN": {
    diffComments: {
      addCommentTitle: "添加行内批注",
      editCommentTitle: "编辑批注",
      placeholder: "输入对该行代码的修改建议或疑问...",
      save: "保存",
      quoteSelection: "仅引用",
      addToDraft: "加入草稿",
      sendNow: "立即发送",
      cancel: "取消",
      edit: "编辑",
      delete: "删除",
      outdatedBadge: "已过时",
      outdatedHint: "对应代码行在内容刷新后已变动",
      sideAdditions: "新增",
      sideDeletions: "删除",
      clearAll: "清空",
      sendComments: "发送 {{count}} 条批注",
      sendingComments: "正在发送...",
      pendingSummary: "{{count}} 条待发送批注",
      pendingFilesSuffix: " · {{files}} 个文件",
      outdatedCountSuffix: " · {{count}} 条已过时",
      reviewTurnHeader: "请根据以下行内代码批注进行修改或回复：",
      queuedToDraftNotice: "已将 {{count}} 条批注加入输入框草稿",
      truncatedDraftNotice:
        "已将 {{queued}} 条批注加入输入框草稿，另有 {{omitted}} 条超出上限并保留待发",
      queuedToHomeNotice: "已将 {{count}} 条批注加入首页输入框",
      truncatedHomeNotice:
        "已将 {{queued}} 条批注加入首页输入框，另有 {{omitted}} 条超出上限并保留待发",
      quotedLinesNotice: "已将所选代码加入输入框引用",
      sentReviewNotice: "已发送 {{count}} 条批注",
      truncatedReviewNotice:
        "已提交 {{sent}} 条批注，另有 {{omitted}} 条超出单次上限并保留待发",
      errorEmptyComment: "批注内容不能为空",
      errorCommentTooLong: "单条批注超出长度上限（{{max}} 字符）",
      errorSingleQuoteLimit: "所选代码超出单条引用长度上限（{{max}} 字符）",
      errorCountLimit: "单次最多保留 {{max}} 条待发送批注",
      errorTotalLimit: "待发送批注总长度已达上限，请先发送或精简内容",
      errorSubmitFailed: "发送批注失败",
      errorThreadReadOnly: "当前对话为只读状态，无法添加或发送批注",
      fileCommentCountAria: "{{count}} 条待发送批注",
    },
  },
  "en-US": {
    diffComments: {
      addCommentTitle: "Add inline comment",
      editCommentTitle: "Edit comment",
      placeholder: "Write feedback or a question for these lines...",
      save: "Save",
      quoteSelection: "Quote",
      addToDraft: "Add to draft",
      sendNow: "Send now",
      cancel: "Cancel",
      edit: "Edit",
      delete: "Delete",
      outdatedBadge: "Outdated",
      outdatedHint: "Target lines changed after refresh",
      sideAdditions: "Added",
      sideDeletions: "Removed",
      clearAll: "Clear",
      sendComments: "Send {{count}} comments",
      sendingComments: "Sending...",
      pendingSummary: "{{count}} pending comments",
      pendingFilesSuffix: " · {{files}} files",
      outdatedCountSuffix: " · {{count}} outdated",
      reviewTurnHeader: "Please address the following inline code comments:",
      queuedToDraftNotice: "Added {{count}} comments to the composer draft",
      truncatedDraftNotice:
        "Added {{queued}} comments to the composer draft; {{omitted}} exceeded the limit and remain pending",
      queuedToHomeNotice: "Added {{count}} comments to the Home composer",
      truncatedHomeNotice:
        "Added {{queued}} comments to the Home composer; {{omitted}} exceeded the limit and remain pending",
      quotedLinesNotice: "Quoted selected lines in the composer",
      sentReviewNotice: "Sent {{count}} comments",
      truncatedReviewNotice:
        "Sent {{sent}} comments; {{omitted}} exceeded the per-message limit and remain pending",
      errorEmptyComment: "Comment cannot be empty",
      errorCommentTooLong: "Comment exceeds the maximum length ({{max}} chars)",
      errorSingleQuoteLimit:
        "Selected code exceeds the single quote limit ({{max}} chars)",
      errorCountLimit: "You can keep up to {{max}} pending comments at once",
      errorTotalLimit: "Pending comments reached the total payload limit",
      errorSubmitFailed: "Failed to submit comments",
      errorThreadReadOnly:
        "Active chat is read-only and cannot accept comments",
      fileCommentCountAria: "{{count}} pending comments",
    },
  },
});
