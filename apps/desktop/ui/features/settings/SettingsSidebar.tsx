/**
 * Renders the settings navigation sidebar that replaces the workspace rail in Settings mode.
 * Preserves the exact width and top/bottom chrome coordinates of the workspace sidebar,
 * with a back-to-workspace button, live search input, and grouped category links.
 */

import { cn } from "cn";
import {
  Archive,
  ArrowLeft,
  BarChart3,
  Bot,
  Database,
  Info,
  Keyboard,
  Palette,
  Plug,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { ScrollFadeViewport } from "@/components/motion";
import {
  ShellSidebarFooter,
  ShellSidebarHeader,
} from "@/components/shell-chrome";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import {
  type SettingsSection,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

type SettingsNavGroupId = "general" | "agents" | "data" | "help";

// Ordered sidebar groups; every nav item belongs to exactly one group, so each row renders once.
const SETTINGS_NAV_GROUPS: readonly {
  id: SettingsNavGroupId;
  titleKey: TranslationKey;
}[] = [
  { id: "general", titleKey: "settings.groupGeneral" },
  { id: "agents", titleKey: "settings.groupAgents" },
  { id: "data", titleKey: "settings.groupData" },
  { id: "help", titleKey: "settings.groupHelp" },
];
interface SettingsNavItem {
  id: SettingsSection;
  group: SettingsNavGroupId;
  labelKey: TranslationKey;
  keywords: readonly string[];
  icon: typeof SlidersHorizontal;
}

const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  {
    id: "general",
    group: "general",
    labelKey: "settings.navGeneral",
    keywords: [
      "language",
      "locale",
      "terminal",
      "shell",
      "pwsh",
      "bash",
      "zsh",
      "worktree",
      "worktrees",
      "git",
      "proxy",
      "network",
      "http",
      "socks5",
      "editor",
      "ide",
      "vscode",
      "tray",
      "语言",
      "常规",
      "终端",
      "默认终端",
      "工作副本",
      "受管",
      "目录",
      "代理",
      "网络",
      "编辑器",
      "托盘",
    ],
    icon: SlidersHorizontal,
  },
  {
    id: "providers",
    group: "agents",
    labelKey: "settings.navProviders",
    keywords: [
      "provider",
      "providers",
      "agent",
      "agents",
      "cli",
      "claude",
      "codex",
      "opencode",
      "pi",
      "acp",
      "antigravity",
      "marketplace",
      "catalog",
      "registry",
      "model",
      "api",
      "key",
      "密钥",
      "模型",
      "智能体",
      "实例",
      "目录",
    ],
    icon: Bot,
  },
  {
    id: "appearance",
    group: "general",
    labelKey: "settings.navAppearance",
    keywords: [
      "theme",
      "dark",
      "light",
      "zoom",
      "scale",
      "font",
      "font size",
      "主题",
      "外观",
      "缩放",
      "字号",
      "字体",
      "代码字号",
    ],
    icon: Palette,
  },
  {
    id: "shortcuts",
    group: "general",
    labelKey: "settings.navShortcuts",
    keywords: ["keyboard", "hotkey", "快捷键"],
    icon: Keyboard,
  },
  {
    id: "extensions-mcp",
    group: "agents",
    labelKey: "extensions.navExternalMcp",
    keywords: [
      "mcp",
      "external",
      "server",
      "tool",
      "trust",
      "外部",
      "服务",
      "扩展",
      "授权",
    ],
    icon: Plug,
  },
  {
    id: "extensions-rules-skills",
    group: "agents",
    labelKey: "extensions.navRulesAndSkills",
    keywords: [
      "rules",
      "skills",
      "agents.md",
      "skill.md",
      "规则",
      "技能",
      "项目规则",
      "扩展",
    ],
    icon: Sparkles,
  },
  {
    id: "usage",
    group: "data",
    labelKey: "settings.navUsage",
    keywords: [
      "usage",
      "stats",
      "token",
      "cost",
      "pricing",
      "runtime",
      "status",
      "quota",
      "rate limit",
      "用量",
      "统计",
      "使用统计",
      "费用",
      "定价",
      "运行状态",
    ],
    icon: BarChart3,
  },
  {
    id: "archive",
    group: "data",
    labelKey: "settings.navArchive",
    keywords: [
      "archive",
      "archived",
      "history",
      "cleanup",
      "delete",
      "restore",
      "归档",
      "归档管理",
      "历史",
      "清理",
      "恢复",
    ],
    icon: Archive,
  },
  {
    id: "data-storage",
    group: "data",
    labelKey: "settings.navDataStorage",
    keywords: [
      "backup",
      "snapshot",
      "sqlite",
      "restore",
      "export",
      "import",
      "external",
      "storage",
      "cleanup",
      "reset",
      "数据",
      "备份",
      "快照",
      "恢复",
      "导出",
      "导入",
      "外部对话",
      "清理",
      "重置",
    ],
    icon: Database,
  },
  {
    id: "about",
    group: "help",
    labelKey: "settings.navAbout",
    keywords: [
      "version",
      "update",
      "release",
      "log",
      "diagnostics",
      "bundle",
      "export",
      "版本",
      "更新",
      "日志",
      "诊断包",
      "导出",
      "关于",
      "帮助",
    ],
    icon: Info,
  },
];

// Filters Settings sidebar navigation items against localized labels and curated search keywords.
export function filterSettingsNavItems(
  rawQuery: string,
  translate: SimpleTranslateFn,
): readonly SettingsNavItem[] {
  if (rawQuery.trim().length === 0) {
    return SETTINGS_NAV_ITEMS;
  }
  return fuzzyFilter(
    SETTINGS_NAV_ITEMS,
    rawQuery,
    (item) => `${translate(item.labelKey)} ${item.keywords.join(" ")}`,
  );
}

// Renders one grouped category section of settings navigation buttons.
function SettingsNavGroup({
  title,
  items,
  activeSection,
  onSelect,
}: {
  title: string;
  items: readonly SettingsNavItem[];
  activeSection: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="settings-nav-group"
      className="flex flex-col items-stretch gap-1"
    >
      <div className="px-2.5 pb-1 text-sm font-medium text-muted-foreground">
        {title}
      </div>
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeSection === item.id;
        const label = t(item.labelKey);
        return (
          <Button
            key={item.id}
            type="button"
            variant="ghost"
            data-testid={`settings-nav-${item.id}`}
            aria-label={label}
            onClick={() => onSelect(item.id)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-base font-normal text-foreground",
              active
                ? "bg-selected hover:bg-selected"
                : "hover:bg-sidebar-accent hover:text-foreground",
            )}
          >
            <Icon className="size-4 shrink-0" />
            <span className="truncate">{label}</span>
          </Button>
        );
      })}
    </div>
  );
}

// Left navigation sidebar displayed when Settings mode is active, preserving full workspace sidebar geometry.
export function SettingsSidebar({
  hideBrandBadge = false,
}: {
  hideBrandBadge?: boolean;
} = {}) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const theme = useSettingsStore((state) => state.settings.theme);
  const cycleTheme = useSettingsStore((state) => state.cycleTheme);
  const settingsSection = useNavigationStore((state) => state.settingsSection);
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const setSettingsSearch = useNavigationStore(
    (state) => state.setSettingsSearch,
  );
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const [inputDraft, setInputDraft] = useState(settingsSearch);
  const [isComposing, setIsComposing] = useState(false);

  const effectiveSearch = isComposing ? settingsSearch : inputDraft;
  const filtered = filterSettingsNavItems(effectiveSearch, t);
  const groups = SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: filtered.filter((item) => item.group === group.id),
  })).filter((group) => group.items.length > 0);

  return (
    <aside
      data-testid="settings-sidebar"
      aria-label={t("sidebar.settings")}
      className="flex h-full w-full min-w-0 flex-1 flex-col bg-transparent text-sidebar-foreground select-none"
    >
      <ShellSidebarHeader platform={platform} hideBrandBadge={hideBrandBadge} />

      <div className="flex flex-col gap-2 px-2 py-3">
        <Button
          type="button"
          variant="ghost"
          data-testid="settings-back-to-workspace"
          aria-label={t("settings.backToWorkspace")}
          onClick={() => setActiveView("home")}
          className="h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-base font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <ArrowLeft className="size-4 shrink-0" />
          <span className="truncate">{t("settings.backToWorkspace")}</span>
        </Button>

        <AppInputGroup className="h-8 rounded-lg border-border bg-transparent hover:border-border-hover">
          <InputGroupAddon align="inline-start">
            <Search className="size-4 text-muted-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            value={inputDraft}
            onCompositionStart={() => {
              setIsComposing(true);
            }}
            onCompositionEnd={(event) => {
              setIsComposing(false);
              const next = event.currentTarget.value;
              setInputDraft(next);
              setSettingsSearch(next);
            }}
            onChange={(event) => {
              const next = event.target.value;
              setInputDraft(next);
              if (!isComposing) {
                setSettingsSearch(next);
              }
            }}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.searchLabel")}
          />
          {inputDraft.trim().length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("sidebar.clearSearch")}
                onClick={() => {
                  setInputDraft("");
                  setSettingsSearch("");
                }}
                className="text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground"
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      <ScrollFadeViewport className="min-h-0 flex-1 px-2 py-1">
        <nav className="flex flex-col gap-4">
          {groups.map((group) => (
            <SettingsNavGroup
              key={group.id}
              title={t(group.titleKey)}
              items={group.items}
              activeSection={settingsSection}
              onSelect={setSettingsSection}
            />
          ))}

          {groups.length === 0 && (
            <p className="px-2.5 py-2 text-sm text-subtle-foreground">
              {t("settings.noSearchMatch")}
            </p>
          )}
        </nav>
      </ScrollFadeViewport>

      <ShellSidebarFooter
        theme={theme}
        onCycleTheme={() => void cycleTheme()}
        settingsActive
        onOpenSettings={() => {}}
      />
    </aside>
  );
}
