/**
 * Renders the settings navigation sidebar that replaces the workspace rail in Settings mode.
 * Provides a back-to-workspace pill, live settings search input, and grouped category links.
 */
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
import { useTranslation } from "react-i18next";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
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
      "privacy",
      "license",
      "licenses",
      "legal",
      "版本",
      "更新",
      "日志",
      "诊断包",
      "导出",
      "隐私",
      "许可",
      "开源",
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
  if (items.length === 0) return null;

  return (
    <div className="flex flex-col gap-0.5">
      <div className="px-2.5 pb-1 text-ui-xs font-medium text-subtle-foreground">
        {title}
      </div>
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeSection === item.id;
        return (
          <Button
            key={item.id}
            type="button"
            variant="ghost"
            onClick={() => onSelect(item.id)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "h-9 w-full justify-start gap-2.5 rounded-lg px-2.5",
              active
                ? "bg-selected font-medium text-foreground hover:bg-selected"
                : "font-normal text-muted-foreground",
            )}
          >
            <Icon className="size-4 shrink-0" />
            <span className="truncate">{t(item.labelKey)}</span>
          </Button>
        );
      })}
    </div>
  );
}

// Full-height left rail displayed when Settings mode is active.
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

  const isMac = platform === "macos";
  const query = settingsSearch.trim().toLowerCase();
  const filtered = filterSettingsNavItems(settingsSearch, t);
  const basicItems = filtered.filter((item) => item.group === "basic");
  const extensionItems = filtered.filter((item) => item.group === "extensions");
  const dataItems = filtered.filter((item) => item.group === "data");
  const diagnosticItems = filtered.filter(
    (item) => item.group === "diagnostics",
  );

  return (
    <aside
      aria-label={t("sidebar.settings")}
      className="flex h-full w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground select-none"
    >
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center gap-2 px-3.5",
          isMac && "pl-20",
        )}
      >
        <BrandBadge />
      </div>

      <div className="flex flex-col gap-2 px-3 pb-3">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setActiveView("home")}
          className="h-9 w-full justify-start gap-2 rounded-lg bg-surface px-3 font-normal text-sidebar-foreground"
        >
          <ArrowLeft className="text-muted-foreground" />
          <span>{t("settings.backToWorkspace")}</span>
        </Button>

        <AppInputGroup className="border-border bg-transparent hover:border-border-hover">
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

      <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-1">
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
          <p className="px-2.5 py-2 text-ui-sm text-subtle-foreground">
            {t("settings.noSearchMatch")}
          </p>
        )}
      </nav>

      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-muted-foreground">
            D
          </span>
          <span className="truncate text-ui-control font-medium text-sidebar-foreground">
            {t("sidebar.localLabel")}
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("settings.backToWorkspace")}
          onClick={() => setActiveView("home")}
          className="text-foreground hover:bg-sidebar-accent"
        >
          <Settings />
        </Button>
      </div>
    </aside>
  );
}
