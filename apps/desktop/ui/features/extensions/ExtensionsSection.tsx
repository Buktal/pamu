/**
 * Unified Settings -> Extensions page consolidating MCP servers, Skills, and Rules
 * under a single page header, segmented tab bar, and shared Scope & Agent toolbar.
 */
import type {
  ProviderCapabilities,
  ProviderInstanceConfig,
  Workspace,
} from "@pamu/contracts";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type ExtensionsTab, useNavigationStore } from "@/state";
import { ExtensionsToolbar } from "./ExtensionsToolbar";
import { ExternalMcpSection } from "./mcp/ExternalMcpSection";
import { RulesSection } from "./RulesSection";
import { SkillsSection } from "./SkillsSection";
import { useExtensionsScope } from "./useWorkspaceExtensions";

const EXTENSIONS_TAB_META: Record<
  ExtensionsTab,
  {
    labelKey:
      | "extensions.navExternalMcp"
      | "extensions.navSkills"
      | "extensions.navRules";
    searchPlaceholderKey:
      | "extensions.mcp.searchPlaceholder"
      | "extensions.skills.searchPlaceholder"
      | "extensions.rules.searchPlaceholder";
    searchAriaLabelKey:
      | "extensions.mcp.searchLabel"
      | "extensions.skills.searchLabel"
      | "extensions.rules.searchLabel";
    testId: string;
  }
> = {
  mcp: {
    labelKey: "extensions.navExternalMcp",
    searchPlaceholderKey: "extensions.mcp.searchPlaceholder",
    searchAriaLabelKey: "extensions.mcp.searchLabel",
    testId: "extensions-tab-mcp",
  },
  skills: {
    labelKey: "extensions.navSkills",
    searchPlaceholderKey: "extensions.skills.searchPlaceholder",
    searchAriaLabelKey: "extensions.skills.searchLabel",
    testId: "extensions-tab-skills",
  },
  rules: {
    labelKey: "extensions.navRules",
    searchPlaceholderKey: "extensions.rules.searchPlaceholder",
    searchAriaLabelKey: "extensions.rules.searchLabel",
    testId: "extensions-tab-rules",
  },
};

const EXTENSIONS_TABS: readonly ExtensionsTab[] = ["mcp", "skills", "rules"];

export interface ExtensionsSectionViewProps {
  activeTab: ExtensionsTab;
  onSelectTab: (tab: ExtensionsTab) => void;
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  providerInstances: readonly ProviderInstanceConfig[];
  selectedProviderInstanceId: string;
  defaultProviderInstanceId: string | null;
  onSelectProviderInstance: (instanceId: string) => void;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  children?: ReactNode;
}

// Pure presentational shell for the unified Extensions section with tabs and shared toolbar.
export function ExtensionsSectionView({
  activeTab,
  onSelectTab,
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId,
  onSelectProviderInstance,
  searchQuery,
  onSearchQueryChange,
  children,
}: ExtensionsSectionViewProps) {
  const { t } = useTranslation();
  const activeMeta = EXTENSIONS_TAB_META[activeTab];

  return (
    <div data-testid="extensions-section" className="flex flex-col gap-5">
      <SettingsPageHeader title={t("extensions.title")} />

      <Tabs
        value={activeTab}
        onValueChange={(nextValue) => {
          if (
            nextValue === "mcp" ||
            nextValue === "skills" ||
            nextValue === "rules"
          ) {
            onSelectTab(nextValue);
          }
        }}
        className="flex-col gap-4"
      >
        <TabsList
          aria-label={t("extensions.tabsLabel")}
          className="h-9 rounded-lg bg-surface p-0.5"
        >
          {EXTENSIONS_TABS.map((tab) => {
            const meta = EXTENSIONS_TAB_META[tab];
            return (
              <TabsTrigger
                key={tab}
                value={tab}
                data-testid={meta.testId}
                className="px-3 text-sm data-active:bg-card data-active:text-foreground dark:data-active:bg-selected"
              >
                {t(meta.labelKey)}
              </TabsTrigger>
            );
          })}
        </TabsList>

        <ExtensionsToolbar
          workspaces={workspaces}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelectWorkspace={onSelectWorkspace}
          scopeTestId="extensions-scope-selector"
          providerInstances={providerInstances}
          selectedProviderInstanceId={selectedProviderInstanceId}
          defaultProviderInstanceId={defaultProviderInstanceId}
          onSelectProviderInstance={onSelectProviderInstance}
          searchQuery={searchQuery}
          onSearchQueryChange={onSearchQueryChange}
          searchPlaceholder={t(activeMeta.searchPlaceholderKey)}
          searchAriaLabel={t(activeMeta.searchAriaLabelKey)}
        />

        <div data-testid={`extensions-panel-${activeTab}`}>{children}</div>
      </Tabs>
    </div>
  );
}

export interface ExtensionsSectionProps {
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
}

// Store-connected unified Extensions page mounting MCP servers, Skills, or Rules in embedded mode.
export function ExtensionsSection({
  providerCapabilitiesByInstance,
}: ExtensionsSectionProps) {
  const activeTab = useNavigationStore((state) => state.extensionsTab);
  const setActiveTab = useNavigationStore((state) => state.setExtensionsTab);
  const {
    workspaces,
    validWorkspaceId,
    setSelectedWorkspaceId,
    providerInstances,
    defaultProviderId,
    effectiveProviderId,
    setSelectedProviderId,
  } = useExtensionsScope();
  const [searchByTab, setSearchByTab] = useState<Record<ExtensionsTab, string>>(
    {
      mcp: "",
      skills: "",
      rules: "",
    },
  );

  const activeSearchQuery = searchByTab[activeTab];
  const handleSearchChange = (value: string) => {
    setSearchByTab((prev) => ({ ...prev, [activeTab]: value }));
  };

  return (
    <ExtensionsSectionView
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      workspaces={workspaces}
      selectedWorkspaceId={validWorkspaceId}
      onSelectWorkspace={setSelectedWorkspaceId}
      providerInstances={providerInstances}
      selectedProviderInstanceId={effectiveProviderId}
      defaultProviderInstanceId={defaultProviderId}
      onSelectProviderInstance={setSelectedProviderId}
      searchQuery={activeSearchQuery}
      onSearchQueryChange={handleSearchChange}
    >
      {activeTab === "mcp" ? (
        <ExternalMcpSection
          providerCapabilitiesByInstance={providerCapabilitiesByInstance}
          embedded
          searchQuery={activeSearchQuery}
        />
      ) : activeTab === "skills" ? (
        <SkillsSection embedded searchQuery={activeSearchQuery} />
      ) : (
        <RulesSection embedded searchQuery={activeSearchQuery} />
      )}
    </ExtensionsSectionView>
  );
}
