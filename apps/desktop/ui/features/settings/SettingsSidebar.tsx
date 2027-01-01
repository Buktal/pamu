/**
 * Renders the settings navigation sidebar that replaces the workspace rail in Settings mode.
 * Shares top/bottom chrome coordinates with the workspace sidebar when expanded, aligns the recessed
 * back button and inline search input along a single 10px rail, and collapses smoothly to a 68px
 * icon rail with right-side hover tooltips and a search popover below 1120px or when toggled.
 */

import { cn } from "cn";
import {
  Archive,
  ArrowLeft,
  BarChart3,
  Bot,
  Database,
  FileText,
  Info,
  Keyboard,
  Palette,
  Plug,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  WandSparkles,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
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
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  ShellSidebarFooter,
  ShellSidebarHeader,
} from "@/components/shell-chrome";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import {
  ORDERED_SETTINGS_SECTIONS,
  SETTINGS_SECTION_KEYWORDS,
  type SettingsSection,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { useCompactSettingsRail } from "./useCompactSettingsRail";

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
  icon: typeof SlidersHorizontal;
}

const SETTINGS_NAV_ITEM_MAP: Readonly<
  Record<SettingsSection, SettingsNavItem>
> = {
  general: {
    id: "general",
    group: "general",
    labelKey: "settings.navGeneral",
    icon: SlidersHorizontal,
  },
  appearance: {
    id: "appearance",
    group: "general",
    labelKey: "settings.navAppearance",
    icon: Palette,
  },
  shortcuts: {
    id: "shortcuts",
    group: "general",
    labelKey: "settings.navShortcuts",
    icon: Keyboard,
  },
  providers: {
    id: "providers",
    group: "agents",
    labelKey: "settings.navProviders",
    icon: Bot,
  },
  "extensions-mcp": {
    id: "extensions-mcp",
    group: "agents",
    labelKey: "extensions.navExternalMcp",
    icon: Plug,
  },
  "extensions-skills": {
    id: "extensions-skills",
    group: "agents",
    labelKey: "extensions.navSkills",
    icon: WandSparkles,
  },
  "extensions-rules": {
    id: "extensions-rules",
    group: "agents",
    labelKey: "extensions.navRules",
    icon: FileText,
  },
  permissions: {
    id: "permissions",
    group: "agents",
    labelKey: "settings.navPermissions",
    icon: ShieldCheck,
  },
  usage: {
    id: "usage",
    group: "data",
    labelKey: "settings.navUsage",
    icon: BarChart3,
  },
  archive: {
    id: "archive",
    group: "data",
    labelKey: "settings.navArchive",
    icon: Archive,
  },
  "data-storage": {
    id: "data-storage",
    group: "data",
    labelKey: "settings.navDataStorage",
    icon: Database,
  },
  about: {
    id: "about",
    group: "help",
    labelKey: "settings.navAbout",
    icon: Info,
  },
};

const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] =
  ORDERED_SETTINGS_SECTIONS.map((id) => SETTINGS_NAV_ITEM_MAP[id]);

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
    (item) =>
      `${translate(item.labelKey)} ${SETTINGS_SECTION_KEYWORDS[item.id].join(" ")}`,
  );
}

// Wraps rail buttons in a right-side hover tooltip strictly while the sidebar is collapsed to icon-rail mode.
function RailTooltip({
  enabled,
  label,
  open,
  children,
}: {
  enabled: boolean;
  label: string;
  open?: boolean;
  children: React.ReactElement;
}) {
  if (!enabled) return children;
  return (
    <Tooltip open={open}>
      <TooltipTrigger render={children} />
      <AppTooltipContent side="right">
        <span className="text-sm font-medium text-tooltip-foreground">
          {label}
        </span>
      </AppTooltipContent>
    </Tooltip>
  );
}

interface SettingsSearchInputController {
  draft: string;
  onDraftChange: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onClear: () => void;
}

// Renders the shared inline settings search input aligned to the 10px rail icon axis.
function SettingsSearchField({
  search,
  className,
}: {
  search: SettingsSearchInputController;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <AppInputGroup
      className={cn(
        "h-8 rounded-lg border-border bg-transparent hover:border-border-hover",
        className,
      )}
    >
      <InputGroupAddon align="inline-start" className="pl-2.5">
        <Search className="size-4 text-muted-foreground" />
      </InputGroupAddon>
      <AppInputGroupInput
        type="text"
        value={search.draft}
        onCompositionStart={search.onCompositionStart}
        onCompositionEnd={(event) =>
          search.onCompositionEnd(event.currentTarget.value)
        }
        onChange={(event) => search.onDraftChange(event.target.value)}
        placeholder={t("settings.searchPlaceholder")}
        aria-label={t("settings.searchLabel")}
        className="pl-2 placeholder:text-subtle-foreground"
      />
      {search.draft.trim().length > 0 && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={t("sidebar.clearSearch")}
            onClick={search.onClear}
            className="text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <X className="size-3" />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </AppInputGroup>
  );
}

// Renders the compact icon-rail search trigger and right-side popover listing filtered settings links.
function CompactSettingsSearchPopover({
  isCompact,
  search,
  filtered,
  activeSection,
  onSelect,
}: {
  isCompact: boolean;
  search: SettingsSearchInputController;
  filtered: readonly SettingsNavItem[];
  activeSection: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}) {
  const { t } = useTranslation();
  const [popoverOpen, setPopoverOpen] = useState(false);

  return (
    <div className="flex justify-center">
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <RailTooltip
          enabled={isCompact}
          label={t("settings.searchLabel")}
          open={popoverOpen ? false : undefined}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-lg"
                data-testid="settings-search-trigger-compact"
                aria-label={t("settings.searchLabel")}
                className="size-10 rounded-xl border-border bg-transparent text-muted-foreground hover:border-border-hover hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <Search className="size-4" />
          </PopoverTrigger>
        </RailTooltip>
        <AppPopoverContent
          side="right"
          align="start"
          sideOffset={8}
          className="flex w-64 flex-col gap-2 p-2"
        >
          <SettingsSearchField search={search} />
          <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">
            {filtered.map((item) => {
              const Icon = item.icon;
              const active = activeSection === item.id;
              return (
                <Button
                  key={item.id}
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    onSelect(item.id);
                    setPopoverOpen(false);
                  }}
                  className={cn(
                    "h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-base font-normal",
                    active
                      ? "bg-selected text-foreground hover:bg-selected"
                      : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{t(item.labelKey)}</span>
                </Button>
              );
            })}
            {filtered.length === 0 && (
              <p className="px-2.5 py-3 text-center text-sm text-subtle-foreground">
                {t("settings.noSearchMatch")}
              </p>
            )}
          </div>
        </AppPopoverContent>
      </Popover>
    </div>
  );
}

// Renders one grouped category section of settings navigation buttons with compact-rail dividers.
function SettingsNavGroup({
  groupId,
  title,
  items,
  activeSection,
  isCompact,
  showCompactDivider,
  onSelect,
}: {
  groupId: SettingsNavGroupId;
  title: string;
  items: readonly SettingsNavItem[];
  activeSection: SettingsSection;
  isCompact: boolean;
  showCompactDivider: boolean;
  onSelect: (section: SettingsSection) => void;
}) {
  const { t } = useTranslation();
  const groupLabelId = `settings-sidebar-group-${groupId}`;

  return (
    <section
      aria-labelledby={groupLabelId}
      data-testid="settings-nav-group"
      className={cn(
        "flex flex-col items-stretch",
        isCompact ? "gap-1.5" : "gap-1",
      )}
    >
      {isCompact && showCompactDivider && (
        <div
          aria-hidden="true"
          className="mx-1.5 my-1.5 border-t border-border/50"
        />
      )}
      <div
        id={groupLabelId}
        className={
          isCompact
            ? "sr-only"
            : "px-2.5 pb-1 text-xs font-medium text-muted-foreground"
        }
      >
        {title}
      </div>
      {items.map((item) => {
        const Icon = item.icon;
        const active = activeSection === item.id;
        const label = t(item.labelKey);
        return (
          <RailTooltip key={item.id} enabled={isCompact} label={label}>
            <Button
              type="button"
              variant="ghost"
              data-testid={`settings-nav-${item.id}`}
              aria-label={label}
              onClick={() => onSelect(item.id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "text-base font-normal transition-colors",
                isCompact
                  ? "mx-auto size-10 justify-center rounded-xl px-0 text-foreground"
                  : "h-8 w-full justify-start gap-2 rounded-lg px-2.5",
                active
                  ? "bg-selected text-foreground hover:bg-selected"
                  : isCompact
                    ? "hover:bg-sidebar-accent hover:text-foreground"
                    : "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
              )}
            >
              <Icon className="size-4 shrink-0" />
              <span className={cn("truncate", isCompact && "sr-only")}>
                {label}
              </span>
            </Button>
          </RailTooltip>
        );
      })}
    </section>
  );
}

// Left navigation sidebar displayed when Settings mode is active, collapsing smoothly in compact mode.
export function SettingsSidebar({
  hideBrandBadge = false,
  compact,
  footerLeadingSlot,
}: {
  hideBrandBadge?: boolean;
  compact?: boolean;
  footerLeadingSlot?: ReactNode;
} = {}) {
  const { t } = useTranslation();
  const hookCompact = useCompactSettingsRail();
  const isCompact = compact ?? hookCompact;
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const theme = useSettingsStore((state) => state.settings.theme);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const settingsSection = useNavigationStore((state) => state.settingsSection);
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const setSettingsSearch = useNavigationStore(
    (state) => state.setSettingsSearch,
  );
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const runGuardedSettingsNavigation = useNavigationStore(
    (state) => state.runGuardedSettingsNavigation,
  );
  const [inputDraft, setInputDraft] = useState(settingsSearch);
  const [isComposing, setIsComposing] = useState(false);

  const effectiveSearch = isComposing ? settingsSearch : inputDraft;
  const filtered = filterSettingsNavItems(effectiveSearch, t);
  const groups = SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: filtered.filter((item) => item.group === group.id),
  })).filter((group) => group.items.length > 0);

  const handleDraftChange = (next: string) => {
    setInputDraft(next);
    if (!isComposing) {
      setSettingsSearch(next);
    }
  };

  const handleCompositionEnd = (next: string) => {
    setIsComposing(false);
    setInputDraft(next);
    setSettingsSearch(next);
  };

  const handleClearSearch = () => {
    setInputDraft("");
    setSettingsSearch("");
  };

  const handleSelectSection = (section: SettingsSection) => {
    if (section === settingsSection) return;
    runGuardedSettingsNavigation(() => setSettingsSection(section));
  };

  const handleBackToWorkspace = () => {
    runGuardedSettingsNavigation(() => setActiveView("home"));
  };

  const searchController: SettingsSearchInputController = {
    draft: inputDraft,
    onDraftChange: handleDraftChange,
    onCompositionStart: () => setIsComposing(true),
    onCompositionEnd: handleCompositionEnd,
    onClear: handleClearSearch,
  };

  return (
    <aside
      data-testid="settings-sidebar"
      data-compact={isCompact ? "true" : "false"}
      aria-label={t("sidebar.settings")}
      className="flex h-full w-full min-w-0 flex-1 flex-col bg-transparent text-sidebar-foreground select-none"
    >
      <ShellSidebarHeader
        platform={platform}
        hideBrandBadge={hideBrandBadge}
        className={cn(platform === "macos" && isCompact && "h-16")}
      />

      <div
        className={cn(
          "flex flex-col",
          isCompact ? "gap-3 px-2 pt-3 pb-3" : "gap-2 pt-3 pr-2.5 pb-2 pl-3.5",
        )}
      >
        <RailTooltip enabled={isCompact} label={t("settings.backToWorkspace")}>
          <Button
            type="button"
            variant="ghost"
            data-testid="settings-back-to-workspace"
            aria-label={t("settings.backToWorkspace")}
            onClick={handleBackToWorkspace}
            className={cn(
              "bg-surface text-base font-normal text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              isCompact
                ? "mx-auto size-10 justify-center rounded-xl px-0"
                : "h-8 w-full justify-start gap-2 rounded-lg px-2.5",
            )}
          >
            <ArrowLeft className="size-4 shrink-0" />
            <span className={cn("truncate", isCompact && "sr-only")}>
              {t("settings.backToWorkspace")}
            </span>
          </Button>
        </RailTooltip>

        {isCompact ? (
          <CompactSettingsSearchPopover
            isCompact={isCompact}
            search={searchController}
            filtered={filtered}
            activeSection={settingsSection}
            onSelect={handleSelectSection}
          />
        ) : (
          <SettingsSearchField search={searchController} />
        )}
      </div>

      <ScrollFadeViewport
        hideScrollbar
        className={cn(
          "min-h-0 flex-1",
          isCompact ? "px-2 py-0 pb-3" : "py-2 pr-2.5 pl-3.5",
        )}
      >
        <nav
          aria-label={t("sidebar.settings")}
          className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-4")}
        >
          {groups.map((group, groupIndex) => (
            <SettingsNavGroup
              key={group.id}
              groupId={group.id}
              title={t(group.titleKey)}
              items={group.items}
              activeSection={settingsSection}
              isCompact={isCompact}
              showCompactDivider={groupIndex > 0}
              onSelect={handleSelectSection}
            />
          ))}

          {!isCompact && groups.length === 0 && (
            <p className="px-2.5 py-2 text-sm text-subtle-foreground">
              {t("settings.noSearchMatch")}
            </p>
          )}
        </nav>
      </ScrollFadeViewport>

      {!isCompact && (
        <ShellSidebarFooter
          theme={theme}
          onSelectTheme={(nextTheme) => void setTheme(nextTheme)}
          settingsActive
          onOpenSettings={handleBackToWorkspace}
          leadingSlot={footerLeadingSlot}
        />
      )}
    </aside>
  );
}
