/**
 * Renders the settings navigation sidebar that replaces the workspace rail in Settings mode.
 * Provides a back-to-workspace pill, live settings search input, and grouped category links.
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
  Settings,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppTooltipContent } from "@/components/Overlays";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import {
  type SettingsSection,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

interface SettingsNavItem {
  id: SettingsSection;
  group: "basic" | "extensions" | "data" | "diagnostics";
  labelKey: TranslationKey;
  keywords: readonly string[];
  icon: typeof SlidersHorizontal;
}

const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  {
    id: "general",
    group: "basic",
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
    group: "basic",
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
      "模型",
      "智能体",
      "实例",
      "目录",
    ],
    icon: Bot,
  },
  {
    id: "appearance",
    group: "basic",
    labelKey: "settings.navAppearance",
    keywords: [
      "theme",
      "dark",
      "light",
      "zoom",
      "scale",
      "主题",
      "外观",
      "缩放",
    ],
    icon: Palette,
  },
  {
    id: "shortcuts",
    group: "basic",
    labelKey: "settings.navShortcuts",
    keywords: ["keyboard", "hotkey", "快捷键"],
    icon: Keyboard,
  },
  {
    id: "extensions-mcp",
    group: "extensions",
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
    group: "extensions",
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
      "storage",
      "cleanup",
      "reset",
      "数据",
      "备份",
      "快照",
      "恢复",
      "导出",
      "清理",
      "重置",
    ],
    icon: Database,
  },
  {
    id: "about",
    group: "diagnostics",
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
    ],
    icon: Info,
  },
];

// Filters Settings sidebar navigation items against localized labels and curated search keywords.
export function filterSettingsNavItems(
  rawQuery: string,
  translate: SimpleTranslateFn,
): readonly SettingsNavItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return SETTINGS_NAV_ITEMS;
  }
  return SETTINGS_NAV_ITEMS.filter(
    (item) =>
      translate(item.labelKey).toLowerCase().includes(query) ||
      item.keywords.some((keyword) => keyword.toLowerCase().includes(query)),
  );
}

// Renders one grouped category section of responsive settings navigation buttons (`68px` icon rail `<lg`, `268px` `>=lg`).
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
  if (items.length === 0) return null;

  return (
    <div className="flex flex-col items-center gap-0.5 lg:items-stretch">
      <div className="hidden px-2.5 pb-1 text-xs font-medium text-subtle-foreground lg:block">
        {title}
      </div>
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeSection === item.id;
        const label = t(item.labelKey);
        return (
          <Tooltip key={item.id}>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  data-testid={`settings-nav-${item.id}`}
                  aria-label={label}
                  onClick={() => onSelect(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "size-9 justify-center rounded-lg px-0 lg:h-8 lg:w-full lg:justify-start lg:gap-2.5 lg:px-2.5",
                    active
                      ? "bg-selected font-medium text-foreground hover:bg-selected"
                      : "font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  )}
                />
              }
            >
              <Icon className="size-4 shrink-0" />
              <span className="sr-only truncate lg:not-sr-only">{label}</span>
            </TooltipTrigger>
            <AppTooltipContent side="right" className="lg:hidden">
              <span>{label}</span>
            </AppTooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

// Responsive left rail displayed when Settings mode is active (`68px` icon rail below `lg`, `268px` from `lg` up).
export function SettingsSidebar() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const settingsSection = useNavigationStore((state) => state.settingsSection);
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const setSettingsSearch = useNavigationStore(
    (state) => state.setSettingsSearch,
  );
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const [isWideRail, setIsWideRail] = useState(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return true;
    }
    return window.matchMedia("(min-width: 1024px)").matches;
  });

  // Tracks the `lg` rail breakpoint so the 68px icon rail ignores hidden search filters.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsWideRail(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const isMac = platform === "macos";
  const effectiveSearch = isWideRail ? settingsSearch : "";
  const query = effectiveSearch.trim().toLowerCase();
  const filtered = filterSettingsNavItems(effectiveSearch, t);
  const basicItems = filtered.filter((item) => item.group === "basic");
  const extensionItems = filtered.filter((item) => item.group === "extensions");
  const dataItems = filtered.filter((item) => item.group === "data");
  const diagnosticItems = filtered.filter(
    (item) => item.group === "diagnostics",
  );

  return (
    <aside
      data-testid="settings-sidebar"
      aria-label={t("sidebar.settings")}
      className="flex h-full w-full min-w-0 flex-1 flex-col bg-transparent text-sidebar-foreground select-none"
    >
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center justify-center gap-2 px-2 lg:justify-start lg:px-3.5",
          isMac && "lg:pl-20",
        )}
      >
        <BrandBadge />
      </div>

      <div className="flex flex-col items-center gap-2 px-2 pb-3 lg:items-stretch lg:px-3">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                data-testid="settings-back-to-workspace"
                aria-label={t("settings.backToWorkspace")}
                onClick={() => setActiveView("home")}
                className="size-9 justify-center rounded-lg bg-surface px-0 font-normal text-sidebar-foreground hover:bg-sidebar-accent lg:h-8 lg:w-full lg:justify-start lg:gap-2 lg:px-2.5"
              />
            }
          >
            <ArrowLeft className="size-4 shrink-0 text-muted-foreground" />
            <span className="sr-only truncate lg:not-sr-only">
              {t("settings.backToWorkspace")}
            </span>
          </TooltipTrigger>
          <AppTooltipContent side="right" className="lg:hidden">
            <span>{t("settings.backToWorkspace")}</span>
          </AppTooltipContent>
        </Tooltip>

        <AppInputGroup className="hidden border-border bg-transparent hover:border-border-hover lg:flex">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            value={settingsSearch}
            onChange={(event) => setSettingsSearch(event.target.value)}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.searchLabel")}
          />
          {query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("sidebar.clearSearch")}
                onClick={() => setSettingsSearch("")}
                className="text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground"
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-1 lg:gap-4 lg:px-2.5">
        <SettingsNavGroup
          title={t("settings.groupBasic")}
          items={basicItems}
          activeSection={settingsSection}
          onSelect={setSettingsSection}
        />

        <SettingsNavGroup
          title={t("extensions.groupTitle")}
          items={extensionItems}
          activeSection={settingsSection}
          onSelect={setSettingsSection}
        />

        <SettingsNavGroup
          title={t("settings.groupData")}
          items={dataItems}
          activeSection={settingsSection}
          onSelect={setSettingsSection}
        />

        <SettingsNavGroup
          title={t("settings.groupDiagnostics")}
          items={diagnosticItems}
          activeSection={settingsSection}
          onSelect={setSettingsSection}
        />

        {filtered.length === 0 && (
          <p className="hidden px-2.5 py-2 text-sm text-subtle-foreground lg:block">
            {t("settings.noSearchMatch")}
          </p>
        )}
      </nav>

      <div className="flex items-center justify-center gap-2 px-2 py-2.5 lg:justify-between lg:px-3">
        <div className="hidden min-w-0 items-center gap-2 lg:flex">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-xs font-medium text-muted-foreground">
            P
          </span>
          <span className="truncate text-sm font-medium text-sidebar-foreground">
            {t("sidebar.localLabel")}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("settings.backToWorkspace")}
                onClick={() => setActiveView("home")}
                className="text-foreground hover:bg-sidebar-accent"
              />
            }
          >
            <Settings />
          </TooltipTrigger>
          <AppTooltipContent side="right" className="lg:hidden">
            <span>{t("settings.backToWorkspace")}</span>
          </AppTooltipContent>
        </Tooltip>
      </div>
    </aside>
  );
}
