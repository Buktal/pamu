/**
 * Bilingual copy for the workspace side pane, file tree, and read-only previews.
 * Owned alongside `features/workspace-pane` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const workspacePaneLocale = defineLocaleBundle({
  "zh-CN": {
    sidePane: {
      tabFiles: "文件",
      tabChanges: "变更",
      openInExternalEditor: "在外部编辑器中打开",
      close: "关闭右侧面板",
      resizeHandleLabel: "调整主工作区与右侧面板宽度",
      noWorkspaceTitle: "尚未选择工作区",
      noWorkspaceDescription:
        "选择或打开本地工作区后，可在此浏览项目文件与变更。",
      filesEmptyTitle: "文件浏览器",
      filesEmptyDescription:
        "已连接工作区「{{name}}」的目录懒加载与 8 MiB 只读文件预览底座。",
      changesEmptyTitle: "本地变更",
      changesEmptyDescription:
        "已就绪查看「{{name}}」的工作区变更与本地 Git 状态。",
      plainFolderHint: "普通目录",
    },
    files: {
      searchLabel: "按路径搜索工作区文件",
      searchPlaceholder: "搜索文件路径…",
      clearSearch: "清空路径搜索",
      searchResultsLabel: "文件搜索结果",
      searching: "正在搜索文件…",
      searchNoMatches: "未找到匹配的文件或目录",
      refresh: "刷新文件树",
      treeAriaLabel: "{{name}} 文件树",
      expandFolder: "展开文件夹 {{name}}",
      collapseFolder: "折叠文件夹 {{name}}",
      directoryTruncatedHint: "当前目录条目较多，仅展示前 2000 项",
      loadingDirectory: "正在读取目录…",
      retry: "重试",
      emptyDirectoryTitle: "空目录",
      emptyDirectoryDescription: "该工作区目录下暂无可展示的文件或子目录。",
      copyRelativePath: "复制相对路径",
      copyAbsolutePath: "复制绝对路径",
      copiedRelativePath: "已复制相对路径",
      copiedAbsolutePath: "已复制绝对路径",
      copyFailed: "复制到剪贴板失败",
      revealInFileManager: "在文件管理器中显示",
      openExternal: "用外部应用打开",
      insertMention: "插入 @ 引用到输入框",
      insertedMentionNotice: "已插入 @{{path}} 引用",
      noActiveComposerForMention: "当前没有可编辑的输入框",
      previewEmptyTitle: "选择文件以只读预览",
      previewEmptyDescription:
        "从左侧文件树点击文件，或通过顶部搜索框快速定位并打开预览。",
      previewAriaLabel: "只读预览 {{path}}",
      breadcrumbLabel: "文件路径导航",
      plainTextHighLineBadge: "大文件纯文本",
      modeRendered: "预览",
      modeSource: "源码",
      toggleWrap: "切换自动换行",
      copyContent: "复制文件内容",
      copiedContent: "已复制文件内容",
      closePreview: "关闭预览",
      loadingPreview: "正在加载文件预览…",
      previewErrorTitle: "无法读取文件预览",
      tooLargeImageDescription:
        "图片体积为 {{size}}，已超过 {{limit}} 只读预览上限，请使用外部应用打开查看。",
      binaryFileDescription:
        "检测到二进制文件（{{type}}，{{size}}），不支持内置文本预览。",
      binaryUnknownType: "未知类型",
      truncatedBannerTitle: "文件超出预览体积上限，已截取安全前段",
      truncatedBannerDescription:
        "完整文件大小 {{size}}（上限 {{limit}}），以下仅展示前 256 KiB 只读内容。",
      collapseFileTree: "收起文件树",
      expandFileTree: "展开文件树",
      openTabsAriaLabel: "已打开的工作区文件标签",
      closeFileTab: "关闭文件标签 {{name}}",
    },
  },
  "en-US": {
    sidePane: {
      tabFiles: "Files",
      tabChanges: "Changes",
      openInExternalEditor: "Open in external editor",
      close: "Close side pane",
      resizeHandleLabel: "Resize workspace and side pane",
      noWorkspaceTitle: "No workspace selected",
      noWorkspaceDescription:
        "Select or open a local workspace to browse files and changes here.",
      filesEmptyTitle: "File Explorer",
      filesEmptyDescription:
        "Connected to lazy directory listing and 8 MiB read-only file preview for {{name}}.",
      changesEmptyTitle: "Local Changes",
      changesEmptyDescription:
        "Ready to inspect working-tree diffs and local Git status for {{name}}.",
      plainFolderHint: "Plain folder",
    },
    files: {
      searchLabel: "Search workspace files by path",
      searchPlaceholder: "Search file path…",
      clearSearch: "Clear path search",
      searchResultsLabel: "File search results",
      searching: "Searching files…",
      searchNoMatches: "No matching files or folders",
      refresh: "Refresh file tree",
      treeAriaLabel: "{{name}} file tree",
      expandFolder: "Expand folder {{name}}",
      collapseFolder: "Collapse folder {{name}}",
      directoryTruncatedHint:
        "Directory has many entries; showing the first 2,000 items",
      loadingDirectory: "Loading directory…",
      retry: "Retry",
      emptyDirectoryTitle: "Empty directory",
      emptyDirectoryDescription:
        "No files or subdirectories to display in this workspace.",
      copyRelativePath: "Copy relative path",
      copyAbsolutePath: "Copy absolute path",
      copiedRelativePath: "Copied relative path",
      copiedAbsolutePath: "Copied absolute path",
      copyFailed: "Failed to copy to clipboard",
      revealInFileManager: "Reveal in File Manager",
      openExternal: "Open with External App",
      insertMention: "Insert @ Reference into Composer",
      insertedMentionNotice: "Inserted @{{path}} reference",
      noActiveComposerForMention: "No editable composer is currently active",
      previewEmptyTitle: "Select a file to preview",
      previewEmptyDescription:
        "Pick a file from the tree or use path search to locate and inspect it read-only.",
      previewAriaLabel: "Read-only preview of {{path}}",
      breadcrumbLabel: "File path breadcrumbs",
      plainTextHighLineBadge: "Plain text (large)",
      modeRendered: "Preview",
      modeSource: "Source",
      toggleWrap: "Toggle line wrap",
      copyContent: "Copy file contents",
      copiedContent: "Copied file contents",
      closePreview: "Close preview",
      loadingPreview: "Loading file preview…",
      previewErrorTitle: "Unable to load file preview",
      tooLargeImageDescription:
        "Image is {{size}}, exceeding the {{limit}} preview cap. Open it in an external app to view.",
      binaryFileDescription:
        "Binary file detected ({{type}}, {{size}}). Built-in text preview is unavailable.",
      binaryUnknownType: "Unknown type",
      truncatedBannerTitle:
        "File exceeds preview size cap; showing safe prefix",
      truncatedBannerDescription:
        "Total size is {{size}} (limit {{limit}}). Showing the first 256 KiB read-only.",
      collapseFileTree: "Collapse file tree",
      expandFileTree: "Expand file tree",
      openTabsAriaLabel: "Open workspace file tabs",
      closeFileTab: "Close file tab {{name}}",
    },
  },
});
