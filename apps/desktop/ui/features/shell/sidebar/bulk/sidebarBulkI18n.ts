/**
 * Bilingual sidebar copy for status/tag filters, custom thread tags, and multi-select bulk actions.
 * Spread into `features/shell/i18n.ts` under the `sidebar` namespace.
 */

export const sidebarBulkMessagesZhCn = {
  statusFilterGroup: "按状态筛选对话",
  tagFilterGroup: "按标签筛选对话",
  filterAll: "全部",
  filterRunning: "运行中",
  filterWaiting: "等待中",
  filterUnread: "未读",
  filterPinned: "已置顶",
  noFilteredThreadsTitle: "没有符合条件的对话",
  noFilteredThreadsDescription:
    "调整状态或标签筛选条件，或清空筛选查看全部对话。",
  clearFiltersAction: "清空筛选",
  bulkActionsLabel: "批量操作",
  bulkSelectedCount: "已选 {{count}} 项",
  bulkSelectAll: "全选",
  bulkDeselectAll: "取消全选",
  bulkCancel: "退出多选",
  bulkTagAction: "标签",
  bulkArchivedToast_one: "已归档 {{count}} 个对话",
  bulkArchivedToast_other: "已归档 {{count}} 个对话",
  bulkArchivedPartialToast:
    "已归档 {{archived}} 个对话，跳过 {{skipped}} 个运行中对话",
  bulkArchiveAllSkippedToast: "所选 {{count}} 个对话均在运行中，暂不可归档",
  bulkDeleteTargetTitle: "已选 {{count}} 个对话",
  editTagsDialogTitle: "编辑对话标签",
  editTagsDialogDescription:
    "添加或移除自定义标签，便于在侧边栏按标签快速筛选。",
  bulkTagDialogTitle: "批量编辑标签（{{count}} 个对话）",
  bulkTagDialogDescription: "为所选对话添加新标签，或点击已有标签标记移除。",
  tagInputPlaceholder: "输入标签名称后按回车…",
  addTagAction: "添加",
  removeTagAria: "移除标签 {{tag}}",
  noTagsAssigned: "暂未添加标签",
  bulkTagsToAdd: "将添加的标签",
  bulkExistingTags: "所选对话已有标签（点击标记移除）",
  suggestedTagsHeading: "快速添加已有标签",
  tagTooLongError: "标签长度不能超过 {{max}} 个字符。",
  tagLimitError: "单个对话最多添加 {{max}} 个标签。",
  tagDialogCancel: "取消",
  tagDialogSave: "保存",
} as const;

export const sidebarBulkMessagesEnUs = {
  statusFilterGroup: "Filter chats by status",
  tagFilterGroup: "Filter chats by tag",
  filterAll: "All",
  filterRunning: "Running",
  filterWaiting: "Waiting",
  filterUnread: "Unread",
  filterPinned: "Pinned",
  noFilteredThreadsTitle: "No matching chats",
  noFilteredThreadsDescription:
    "Try another status or tag filter, or clear filters to view all chats.",
  clearFiltersAction: "Clear filters",
  bulkActionsLabel: "Bulk chat actions",
  bulkSelectedCount: "{{count}} selected",
  bulkSelectAll: "Select all",
  bulkDeselectAll: "Deselect all",
  bulkCancel: "Cancel selection",
  bulkTagAction: "Tag",
  bulkArchivedToast_one: "Archived {{count}} chat",
  bulkArchivedToast_other: "Archived {{count}} chats",
  bulkArchivedPartialToast:
    "Archived {{archived}} chats, skipped {{skipped}} running",
  bulkArchiveAllSkippedToast:
    "All {{count}} selected chats are running and could not be archived",
  bulkDeleteTargetTitle: "{{count}} selected chats",
  editTagsDialogTitle: "Edit chat tags",
  editTagsDialogDescription:
    "Add or remove custom tags to quickly filter chats in the sidebar.",
  bulkTagDialogTitle: "Edit tags for {{count}} chats",
  bulkTagDialogDescription:
    "Add new tags to selected chats, or click an existing tag to remove it.",
  tagInputPlaceholder: "Type a tag and press Enter…",
  addTagAction: "Add",
  removeTagAria: "Remove tag {{tag}}",
  noTagsAssigned: "No tags assigned yet",
  bulkTagsToAdd: "Tags to add",
  bulkExistingTags: "Existing tags on selected chats (click to remove)",
  suggestedTagsHeading: "Quick-add existing tags",
  tagTooLongError: "Tags cannot exceed {{max}} characters.",
  tagLimitError: "A chat can have at most {{max}} tags.",
  tagDialogCancel: "Cancel",
  tagDialogSave: "Save",
} as const;
