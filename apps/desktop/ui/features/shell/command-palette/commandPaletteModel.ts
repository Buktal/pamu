/**
 * Command palette entry builders, query parser, multi-token matcher, unified row ordering,
 * and workspace navigation helper for the Mod+K command palette and thread search dialog.
 */

import type {
  ThreadSearchHit,
  Workspace,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import {
  ORDERED_SETTINGS_SECTIONS,
  SETTINGS_SECTION_KEYWORDS,
  type SettingsSection,
} from "@/state";

export type CommandPaletteEntry =
  | {
      kind: "action";
      id: string;
      label: string;
      keywords: readonly string[];
      shortcutHint?: string;
      execute: () => void;
    }
  | {
      kind: "workspace";
      id: string;
      workspaceId: string;
      name: string;
      path: string;
      isGitRepo: boolean;
      isActive: boolean;
      execute: () => void;
    }
  | {
      kind: "settings";
      id: string;
      section: SettingsSection;
      label: string;
      keywords: readonly string[];
      execute: () => void;
    };

export type UnifiedPaletteRow =
  | { kind: "command"; entry: CommandPaletteEntry }
  | { kind: "hit"; hit: ThreadSearchHit }
  | { kind: "file"; entry: WorkspaceFileEntry };

export interface ParsedPaletteQuery {
  commandOnly: boolean;
  text: string;
}

export interface GroupedCommandPaletteEntries {
  actions: Extract<CommandPaletteEntry, { kind: "action" }>[];
  workspaces: Extract<CommandPaletteEntry, { kind: "workspace" }>[];
  settings: Extract<CommandPaletteEntry, { kind: "settings" }>[];
}

export const DEFAULT_QUICK_ACTION_LIMIT = 5;

export interface CommandPaletteActionLabels {
  newThread: string;
  openSchedules: string;
  toggleSidebar: string;
  toggleSidePane: string;
  openFilesPane: string;
  openChangesPane: string;
  gitCommit: string;
  gitPush: string;
  gitCreateBranch: string;
  gitPullRequest: string;
  manageWorktrees: string;
  toggleTerminal: string;
  openInExternalEditor: string;
  cycleTheme: string;
  zoomIn: string;
  zoomOut: string;
  zoomReset: string;
  openSettings: string;
  exportDiagnostics: string;
  openAbout: string;
  settingsSectionLabels: Record<SettingsSection, string>;
}

export interface CommandPaletteActionHandlers {
  onNewThread: () => void;
  onOpenSchedules: () => void;
  onToggleSidebar?: () => void;
  onToggleSidePane: () => void;
  onOpenFilesPane: () => void;
  onOpenChangesPane: () => void;
  onGitCommit?: () => void;
  onGitPush?: () => void;
  onGitCreateBranch?: () => void;
  onGitPullRequest?: () => void;
  onManageWorktrees?: () => void;
  onToggleTerminal?: () => void;
  onOpenInExternalEditor?: () => void;
  onCycleTheme: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onOpenSettingsSection: (section: SettingsSection) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onExportDiagnostics: () => void;
  onOpenAbout: () => void;
}

// Parses raw palette input, detecting the leading '>' command-only filter prefix.
export function parsePaletteQuery(rawQuery: string): ParsedPaletteQuery {
  const trimmed = rawQuery.trim();
  if (trimmed.startsWith(">")) {
    return {
      commandOnly: true,
      text: trimmed.slice(1).trim(),
    };
  }
  return {
    commandOnly: false,
    text: trimmed,
  };
}

export interface CommandPaletteShortcuts {
  newThread?: string;
  toggleSidebar?: string;
  toggleSidePane?: string;
  toggleTerminal?: string;
  openSettings?: string;
  zoomIn?: string;
  zoomOut?: string;
  zoomReset?: string;
}

interface ActionSpec {
  id: string;
  labelKey: Exclude<keyof CommandPaletteActionLabels, "settingsSectionLabels">;
  shortcutKey?: keyof CommandPaletteShortcuts;
  keywords: readonly string[];
  resolveHandler: (
    handlers: CommandPaletteActionHandlers,
  ) => (() => void) | undefined;
}

const ACTION_SPECS: readonly ActionSpec[] = [
  {
    id: "action:new-thread",
    labelKey: "newThread",
    shortcutKey: "newThread",
    keywords: ["new", "thread", "新建", "线程"],
    resolveHandler: (h) => h.onNewThread,
  },
  {
    id: "action:open-schedules",
    labelKey: "openSchedules",
    keywords: ["schedule", "scheduled", "timer", "auto", "定时", "任务"],
    resolveHandler: (h) => h.onOpenSchedules,
  },
  {
    id: "action:toggle-sidebar",
    labelKey: "toggleSidebar",
    shortcutKey: "toggleSidebar",
    keywords: ["sidebar", "toggle", "panel", "侧边栏"],
    resolveHandler: (h) => h.onToggleSidebar,
  },
  {
    id: "action:toggle-side-pane",
    labelKey: "toggleSidePane",
    shortcutKey: "toggleSidePane",
    keywords: ["side", "pane", "files", "changes", "右侧", "面板"],
    resolveHandler: (h) => h.onToggleSidePane,
  },
  {
    id: "action:toggle-terminal",
    labelKey: "toggleTerminal",
    shortcutKey: "toggleTerminal",
    keywords: ["terminal", "shell", "console", "pty", "终端"],
    resolveHandler: (h) => h.onToggleTerminal,
  },
  {
    id: "action:open-settings",
    labelKey: "openSettings",
    shortcutKey: "openSettings",
    keywords: ["settings", "preferences", "config", "设置", "偏好"],
    resolveHandler: (h) => () => h.onOpenSettingsSection("general"),
  },
  {
    id: "action:open-external-editor",
    labelKey: "openInExternalEditor",
    keywords: ["editor", "ide", "code", "cursor", "zed", "外部编辑器"],
    resolveHandler: (h) => h.onOpenInExternalEditor,
  },
  {
    id: "action:open-files-pane",
    labelKey: "openFilesPane",
    keywords: ["files", "explorer", "tree", "grep", "文件"],
    resolveHandler: (h) => h.onOpenFilesPane,
  },
  {
    id: "action:open-changes-pane",
    labelKey: "openChangesPane",
    keywords: ["changes", "git", "diff", "commit", "变更"],
    resolveHandler: (h) => h.onOpenChangesPane,
  },
  {
    id: "action:git-commit",
    labelKey: "gitCommit",
    keywords: ["git", "commit", "stage", "changes", "提交", "变更"],
    resolveHandler: (h) => h.onGitCommit,
  },
  {
    id: "action:git-push",
    labelKey: "gitPush",
    keywords: ["git", "push", "remote", "upstream", "推送", "远端"],
    resolveHandler: (h) => h.onGitPush,
  },
  {
    id: "action:git-create-branch",
    labelKey: "gitCreateBranch",
    keywords: [
      "git",
      "branch",
      "create",
      "new",
      "checkout",
      "分支",
      "新建分支",
    ],
    resolveHandler: (h) => h.onGitCreateBranch,
  },
  {
    id: "action:git-pull-request",
    labelKey: "gitPullRequest",
    keywords: [
      "git",
      "pr",
      "pull",
      "request",
      "github",
      "gitlab",
      "拉取请求",
      "合并请求",
    ],
    resolveHandler: (h) => h.onGitPullRequest,
  },
  {
    id: "action:manage-worktrees",
    labelKey: "manageWorktrees",
    keywords: [
      "git",
      "worktree",
      "worktrees",
      "manage",
      "copy",
      "工作副本",
      "管理工作副本",
    ],
    resolveHandler: (h) => h.onManageWorktrees,
  },
  {
    id: "action:cycle-theme",
    labelKey: "cycleTheme",
    keywords: ["theme", "dark", "light", "system", "主题", "深色", "浅色"],
    resolveHandler: (h) => h.onCycleTheme,
  },
  {
    id: "action:zoom-in",
    labelKey: "zoomIn",
    shortcutKey: "zoomIn",
    keywords: ["zoom", "in", "larger", "scale", "放大", "缩放"],
    resolveHandler: (h) => h.onZoomIn,
  },
  {
    id: "action:zoom-out",
    labelKey: "zoomOut",
    shortcutKey: "zoomOut",
    keywords: ["zoom", "out", "smaller", "scale", "缩小", "缩放"],
    resolveHandler: (h) => h.onZoomOut,
  },
  {
    id: "action:zoom-reset",
    labelKey: "zoomReset",
    shortcutKey: "zoomReset",
    keywords: ["zoom", "reset", "100%", "default", "重置缩放"],
    resolveHandler: (h) => h.onZoomReset,
  },
  {
    id: "action:export-diagnostics",
    labelKey: "exportDiagnostics",
    keywords: [
      "diagnostics",
      "diagnostic",
      "bundle",
      "export",
      "logs",
      "debug",
      "诊断",
      "诊断包",
      "导出",
      "日志",
    ],
    resolveHandler: (h) => h.onExportDiagnostics,
  },
  {
    id: "action:open-about",
    labelKey: "openAbout",
    keywords: ["about", "version", "pamu", "关于"],
    resolveHandler: (h) => h.onOpenAbout,
  },
];

// Builds quick shell action entries for the command palette.
function buildActionEntries(
  labels: CommandPaletteActionLabels,
  handlers: CommandPaletteActionHandlers,
  shortcuts?: CommandPaletteShortcuts,
): CommandPaletteEntry[] {
  const actions: CommandPaletteEntry[] = [];
  for (const spec of ACTION_SPECS) {
    const execute = spec.resolveHandler(handlers);
    if (!execute) continue;
    actions.push({
      kind: "action",
      id: spec.id,
      label: labels[spec.labelKey],
      keywords: spec.keywords,
      shortcutHint: spec.shortcutKey
        ? shortcuts?.[spec.shortcutKey]
        : undefined,
      execute,
    });
  }
  return actions;
}

// Builds the full set of quick actions, workspace jumps, and settings section entries.
export function buildCommandPaletteEntries(params: {
  labels: CommandPaletteActionLabels;
  handlers: CommandPaletteActionHandlers;
  workspaces: readonly Workspace[];
  activeWorkspaceId: string | null;
  shortcuts?: CommandPaletteShortcuts;
}): CommandPaletteEntry[] {
  const { labels, handlers, workspaces, activeWorkspaceId, shortcuts } = params;
  const entries = buildActionEntries(labels, handlers, shortcuts);

  for (const workspace of workspaces) {
    entries.push({
      kind: "workspace",
      id: `workspace:${workspace.id}`,
      workspaceId: workspace.id,
      name: workspace.name,
      path: workspace.path,
      isGitRepo: workspace.isGitRepo,
      isActive: workspace.id === activeWorkspaceId,
      execute: () => handlers.onSelectWorkspace(workspace.id),
    });
  }

  for (const section of ORDERED_SETTINGS_SECTIONS) {
    entries.push({
      kind: "settings",
      id: `settings:${section}`,
      section,
      label: labels.settingsSectionLabels[section],
      keywords: SETTINGS_SECTION_KEYWORDS[section],
      execute: () => handlers.onOpenSettingsSection(section),
    });
  }

  return entries;
}

// Produces the searchable text corpus for a single palette entry.
function entrySearchText(entry: CommandPaletteEntry): string {
  if (entry.kind === "workspace") {
    return `${entry.name} ${entry.path} workspace 工作区`;
  }
  return `${entry.label} ${entry.keywords.join(" ")}`;
}

// Filters and ranks command palette entries via the shared fuzzy matcher.
export function filterCommandPaletteEntries(
  entries: readonly CommandPaletteEntry[],
  rawQuery: string,
): CommandPaletteEntry[] {
  const parsed = parsePaletteQuery(rawQuery);
  if (!parsed.text) {
    if (parsed.commandOnly) {
      return [...entries];
    }
    return entries
      .filter((entry) => entry.kind === "action")
      .slice(0, DEFAULT_QUICK_ACTION_LIMIT);
  }

  return fuzzyFilter(entries, parsed.text, entrySearchText);
}

// Groups filtered command palette entries into actions, workspaces, and settings buckets.
export function groupCommandPaletteEntries(
  entries: readonly CommandPaletteEntry[],
): GroupedCommandPaletteEntries {
  const actions: Extract<CommandPaletteEntry, { kind: "action" }>[] = [];
  const workspaces: Extract<CommandPaletteEntry, { kind: "workspace" }>[] = [];
  const settings: Extract<CommandPaletteEntry, { kind: "settings" }>[] = [];
  for (const entry of entries) {
    if (entry.kind === "action") actions.push(entry);
    else if (entry.kind === "workspace") workspaces.push(entry);
    else settings.push(entry);
  }
  return { actions, workspaces, settings };
}

// Merges grouped command entries, thread search hits, and workspace file hits into one linear sequence.
export function buildUnifiedPaletteRows(
  groupedEntries: GroupedCommandPaletteEntries,
  hits: readonly ThreadSearchHit[],
  fileHits: readonly WorkspaceFileEntry[] = [],
): UnifiedPaletteRow[] {
  const rows: UnifiedPaletteRow[] = [];
  for (const entry of groupedEntries.actions) {
    rows.push({ kind: "command", entry });
  }
  for (const entry of groupedEntries.workspaces) {
    rows.push({ kind: "command", entry });
  }
  for (const entry of groupedEntries.settings) {
    rows.push({ kind: "command", entry });
  }
  for (const hit of hits) {
    rows.push({ kind: "hit", hit });
  }
  for (const entry of fileHits) {
    rows.push({ kind: "file", entry });
  }
  return rows;
}
