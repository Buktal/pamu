/**
 * Bilingual copy for online skill discovery (`skills.sh`) and remote GitHub/GitLab repository
 * archive installation in Settings -> Skills.
 * Owned alongside `features/extensions/skills` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const remoteSkillsLocale = defineLocaleBundle({
  "zh-CN": {
    remoteSkills: {
      discoverAction: "在线安装",
      importRemoteDirectory: "从 skills.sh 搜索安装…",
      importRemoteRepo: "从 GitHub / GitLab 仓库安装…",
      dialogTitle: "在线安装技能",
      tabDirectory: "skills.sh 目录",
      tabRepository: "GitHub / GitLab 仓库",
      targetScopeWorkspace: "安装至当前工作区「{{name}}」(.agents/skills)",
      targetScopeGlobal: "安装至全局目录 (~/.agents/skills)",
      searchPlaceholder: "输入关键词搜索 skills.sh（如 react、tdd）…",
      searchAriaLabel: "搜索 skills.sh 公开技能目录",
      searchButton: "搜索",
      searchPrompt: "输入关键词检索公开技能目录并一键安装。",
      searchEmpty: "未找到匹配的公开技能。",
      searchTruncated: "结果较多，仅展示前 {{count}} 条。",
      installButton: "安装",
      installingButton: "安装中…",
      installsCount: "{{count}} 次安装",
      sourceLabel: "仓库地址或 owner/repo",
      sourcePlaceholder: "例如 owner/repo 或 https://github.com/owner/repo",
      sourceHint: "支持公开 GitHub / GitLab 仓库链接或 owner/repo 简写。",
      refLabel: "分支 / 标签（可选）",
      refPlaceholder: "留空使用默认分支",
      subpathLabel: "子路径（可选）",
      subpathPlaceholder: "例如 skills/react-best-practices",
      sourceRequired: "请输入仓库地址或 owner/repo。",
      cancel: "取消",
      submitInstall: "下载并安装",
    },
  },
  "en-US": {
    remoteSkills: {
      discoverAction: "Install online",
      importRemoteDirectory: "Search skills.sh…",
      importRemoteRepo: "Install from GitHub / GitLab…",
      dialogTitle: "Install online skill",
      tabDirectory: "skills.sh directory",
      tabRepository: "GitHub / GitLab repo",
      targetScopeWorkspace:
        'Installing to workspace "{{name}}" (.agents/skills)',
      targetScopeGlobal: "Installing to global skills (~/.agents/skills)",
      searchPlaceholder: "Search skills.sh (e.g. react, tdd)…",
      searchAriaLabel: "Search public skills.sh directory",
      searchButton: "Search",
      searchPrompt:
        "Enter keywords to search the public skills directory and install with one click.",
      searchEmpty: "No matching public skills found.",
      searchTruncated: "Showing the top {{count}} results.",
      installButton: "Install",
      installingButton: "Installing…",
      installsCount: "{{count}} installs",
      sourceLabel: "Repository URL or owner/repo",
      sourcePlaceholder: "e.g. owner/repo or https://github.com/owner/repo",
      sourceHint:
        "Supports public GitHub or GitLab repository URLs and owner/repo shorthand.",
      refLabel: "Branch / tag (optional)",
      refPlaceholder: "Leave blank for default branch",
      subpathLabel: "Subpath (optional)",
      subpathPlaceholder: "e.g. skills/react-best-practices",
      sourceRequired: "Enter a repository URL or owner/repo.",
      cancel: "Cancel",
      submitInstall: "Download & install",
    },
  },
});
