/**
 * Settings -> Rules view.
 * Shows scope/agent selectors, search, domain-scoped discovery diagnostics, grouped workspace
 * and global read-only rule cards with corner effectiveness dots, a bounded preview detail dialog,
 * and direct opening of original rule files in an external editor.
 */
import type {
  ProjectRuleEntry,
  ProviderInstanceConfig,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import { ExternalLink, FileText } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogHeader,
  AppDialogTitle,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { formatByteSize } from "@/lib/format";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { appToast } from "@/state";
import {
  ExtensionDetailField,
  ExtensionDetailPathField,
  ExtensionsRefreshButton,
} from "./ExtensionDetailParts";
import { ExtensionsDiagnosticsAlert } from "./ExtensionsDiagnosticsAlert";
import { ExtensionsToolbar } from "./ExtensionsToolbar";
import {
  type OpenExtensionFileTarget,
  openWorkspaceExtensionFile,
  resolveExtensionFileTarget,
} from "./extensionFileOpener";
import {
  filterProjectRules,
  filterRuleDiagnostics,
  groupProjectRules,
  resolveProviderRuleHints,
  scopeProjectRulesForProvider,
} from "./skillHelpers";
import { useExtensionsScope } from "./useWorkspaceExtensions";

export interface RulesSectionBodyProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  providerInstances?: readonly ProviderInstanceConfig[];
  selectedProviderInstanceId?: string;
  defaultProviderInstanceId?: string | null;
  onSelectProviderInstance?: (instanceId: string) => void;
  snapshot: WorkspaceExtensionsSnapshot;
  isFetching?: boolean;
  onRefresh: () => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
  embedded?: boolean;
  searchQuery?: string;
}

// Maps rule effectiveness state to its corner indicator dot token.
function effectivenessDotClass(
  effectiveness: ProjectRuleEntry["effectiveness"],
): string {
  if (effectiveness === "active") return "bg-success";
  if (effectiveness === "unreadable") return "bg-destructive";
  return "bg-subtle-foreground";
}

// Read-only detail dialog inspecting one rule file's metadata, diagnostics, and bounded preview.
function RuleDetailDialog({
  rule,
  onClose,
  onOpenFile,
}: {
  rule: ProjectRuleEntry | null;
  onClose: () => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}) {
  const { t } = useTranslation();
  const openTarget = rule
    ? resolveExtensionFileTarget({
        scope: rule.scope,
        workspaceId: rule.workspaceId,
        relativePath: rule.relativePath,
        displayPath: rule.displayPath,
      })
    : null;

  return (
    <Dialog
      open={rule !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[min(80vh,640px)] flex-col gap-0 overflow-hidden p-0 max-w-xl">
        {rule && (
          <>
            <AppDialogHeader flush>
              <AppDialogTitle className="truncate">{rule.title}</AppDialogTitle>
            </AppDialogHeader>

            <AppDialogBody className="space-y-4 px-5 py-4 [scrollbar-gutter:auto]">
              <div className="grid grid-cols-2 gap-x-6 gap-y-3">
                <ExtensionDetailField
                  label={t("extensions.detail.scope")}
                  value={t(`extensions.scopeBadge.${rule.scope}`)}
                />
                <ExtensionDetailField
                  label={t("extensions.detail.status")}
                  value={t(
                    `extensions.effectivenessBadge.${rule.effectiveness}`,
                  )}
                />
                {rule.recognizedBy.length > 0 && (
                  <ExtensionDetailField
                    label={t("extensions.detail.recognizedBy")}
                    value={rule.recognizedBy
                      .map(providerDisplayLabel)
                      .join(", ")}
                  />
                )}
                <ExtensionDetailField
                  label={t("extensions.detail.fileSize")}
                  value={formatByteSize(rule.sizeBytes)}
                />
                <ExtensionDetailPathField
                  label={t("extensions.detail.path")}
                  displayPath={rule.displayPath}
                  openTarget={openTarget}
                  onOpenFile={onOpenFile}
                />
              </div>

              {rule.diagnostic && (
                <StatusAlert
                  tone="destructive"
                  density="compact"
                  title={rule.diagnostic}
                />
              )}

              {rule.preview !== null && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {t("extensions.rules.previewLabel")}
                    </span>
                    {rule.truncated && (
                      <span className="text-xs text-warning-surface-foreground">
                        {t("extensions.rulePreviewTruncated")}
                      </span>
                    )}
                  </div>
                  <pre
                    data-testid="rule-detail-preview"
                    className="m-0 max-h-72 overflow-auto rounded-lg bg-surface-recessed p-3.5 font-mono text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground"
                  >
                    {rule.preview}
                  </pre>
                </div>
              )}
            </AppDialogBody>
          </>
        )}
      </AppDialogContent>
    </Dialog>
  );
}

// Renders one pill-free read-only project rule row with corner effectiveness dot, detail trigger, and editor action.
function ProjectRuleRow({
  rule,
  onInspect,
  onOpenFile,
}: {
  rule: ProjectRuleEntry;
  onInspect: (rule: ProjectRuleEntry) => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}) {
  const { t } = useTranslation();
  const openTarget = resolveExtensionFileTarget({
    scope: rule.scope,
    workspaceId: rule.workspaceId,
    relativePath: rule.relativePath,
    displayPath: rule.displayPath,
  });
  const providerLabels = rule.recognizedBy.map(providerDisplayLabel).join(", ");

  return (
    <div
      data-testid={`rule-row-${rule.id}`}
      className="flex flex-col gap-1.5 px-4 py-3 transition-colors hover:bg-hover"
    >
      <div className="flex items-center justify-between gap-3">
        <Pressable
          type="button"
          data-testid={`rule-detail-trigger-${rule.id}`}
          onClick={() => onInspect(rule)}
          className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left"
        >
          <span
            title={t(`extensions.effectivenessBadge.${rule.effectiveness}`)}
            className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground"
          >
            <FileText className="size-4" aria-hidden="true" />
            <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-card">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2.5 rounded-full",
                  effectivenessDotClass(rule.effectiveness),
                )}
              />
            </span>
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-base font-medium text-foreground">
              {rule.title}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-subtle-foreground">
              <span className="truncate font-mono">{rule.displayPath}</span>
              {providerLabels && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0 truncate">{providerLabels}</span>
                </>
              )}
              {rule.effectiveness !== "active" && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className={cn(
                      "shrink-0",
                      rule.effectiveness === "unreadable" &&
                        "text-destructive-surface-foreground",
                    )}
                  >
                    {t(`extensions.effectivenessBadge.${rule.effectiveness}`)}
                  </span>
                </>
              )}
            </div>
          </div>
        </Pressable>

        {openTarget && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid={`rule-open-${rule.id}`}
                  aria-label={`${rule.title} - ${t("extensions.openInExternalApp")}`}
                  onClick={() => onOpenFile(openTarget)}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                />
              }
            >
              <ExternalLink className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent>
              {t("extensions.openInExternalApp")}
            </AppTooltipContent>
          </Tooltip>
        )}
      </div>

      {rule.diagnostic && (
        <p className="m-0 pl-12.5 text-sm text-destructive-surface-foreground">
          {rule.diagnostic}
        </p>
      )}
    </div>
  );
}

// Pure presentational body exported for deterministic unit testing and SettingsView integration.
export function RulesSectionBody({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId = null,
  onSelectProviderInstance,
  snapshot,
  isFetching = false,
  onRefresh,
  onOpenFile,
  embedded = false,
  searchQuery: externalSearchQuery,
}: RulesSectionBodyProps) {
  const { t } = useTranslation();
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const searchQuery = externalSearchQuery ?? localSearchQuery;
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);

  const activeProviderKind = useMemo(() => {
    const selectedInstance = selectedProviderInstanceId
      ? providerInstances?.find(
          (inst) => inst.id === selectedProviderInstanceId,
        )
      : undefined;
    return selectedInstance?.providerKind ?? snapshot.activeProvider ?? null;
  }, [providerInstances, selectedProviderInstanceId, snapshot.activeProvider]);
  const scopedRules = useMemo(
    () => scopeProjectRulesForProvider(snapshot.rules, activeProviderKind),
    [activeProviderKind, snapshot.rules],
  );
  const filteredRules = useMemo(
    () => filterProjectRules(scopedRules, searchQuery),
    [scopedRules, searchQuery],
  );
  const grouped = useMemo(
    () => groupProjectRules(filteredRules),
    [filteredRules],
  );
  const ruleDiagnostics = useMemo(
    () => filterRuleDiagnostics(snapshot.diagnostics, snapshot.rulesTruncated),
    [snapshot.diagnostics, snapshot.rulesTruncated],
  );
  const isSearching = searchQuery.trim().length > 0;
  const selectedRule = selectedRuleId
    ? (scopedRules.find((item) => item.id === selectedRuleId) ?? null)
    : null;
  const providerRuleHints = useMemo(
    () => resolveProviderRuleHints(activeProviderKind),
    [activeProviderKind],
  );
  const emptyWorkspaceDescription = providerRuleHints
    ? t("extensions.rules.emptyWorkspaceForProviderDescription", {
        paths: providerRuleHints.workspace,
      })
    : t("extensions.rules.emptyWorkspaceDescription");
  const emptyGlobalDescription = providerRuleHints
    ? t("extensions.rules.emptyGlobalForProviderDescription", {
        paths: providerRuleHints.userGlobal,
      })
    : t("extensions.rules.emptyGlobalDescription");

  const showWorkspaceSection =
    selectedWorkspaceId !== null &&
    (!isSearching || grouped.workspace.length > 0);
  const showGlobalSection =
    selectedWorkspaceId === null
      ? !isSearching || grouped.userGlobal.length > 0
      : grouped.userGlobal.length > 0;
  const firstSection = showWorkspaceSection
    ? "workspace"
    : showGlobalSection
      ? "global"
      : null;

  const refreshIconButton = (
    <ExtensionsRefreshButton
      isFetching={isFetching}
      testId="rules-refresh-btn"
      onRefresh={onRefresh}
    />
  );

  const renderRuleCard = (
    items: readonly ProjectRuleEntry[],
    testId: string,
  ) => (
    <SettingsCard testId={testId} className="divide-border/50">
      {items.map((rule) => (
        <ProjectRuleRow
          key={rule.id}
          rule={rule}
          onInspect={(item) => setSelectedRuleId(item.id)}
          onOpenFile={onOpenFile}
        />
      ))}
    </SettingsCard>
  );

  return (
    <div data-testid="rules-section" className="flex flex-col gap-6">
      {!embedded && (
        <>
          <SettingsPageHeader title={t("extensions.rules.title")} />

          <ExtensionsToolbar
            workspaces={workspaces}
            selectedWorkspaceId={selectedWorkspaceId}
            onSelectWorkspace={onSelectWorkspace}
            scopeTestId="rules-scope-selector"
            providerInstances={providerInstances}
            selectedProviderInstanceId={selectedProviderInstanceId}
            defaultProviderInstanceId={defaultProviderInstanceId}
            onSelectProviderInstance={onSelectProviderInstance}
            searchQuery={searchQuery}
            onSearchQueryChange={setLocalSearchQuery}
            searchPlaceholder={t("extensions.rules.searchPlaceholder")}
            searchAriaLabel={t("extensions.rules.searchLabel")}
          />
        </>
      )}

      <ExtensionsDiagnosticsAlert kind="rules" diagnostics={ruleDiagnostics} />

      {isSearching && filteredRules.length === 0 ? (
        <SettingsDashedEmptyState
          testId="rules-empty-state"
          title={t("extensions.noMatchingResults")}
          action={
            <ExtensionsRefreshButton
              isFetching={isFetching}
              testId="rules-refresh-btn"
              mode="button"
              onRefresh={onRefresh}
            />
          }
        />
      ) : (
        <div className="flex flex-col gap-6">
          {showWorkspaceSection && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.rules.sectionWorkspaceTitle")}
                count={grouped.workspace.length}
                actions={
                  firstSection === "workspace" ? refreshIconButton : undefined
                }
              />
              {grouped.workspace.length > 0 ? (
                renderRuleCard(grouped.workspace, "rules-workspace-section")
              ) : (
                <SettingsDashedEmptyState
                  testId="rules-workspace-empty"
                  title={t("extensions.rules.emptyWorkspaceTitle")}
                  description={emptyWorkspaceDescription}
                />
              )}
            </section>
          )}

          {showGlobalSection && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.rules.sectionGlobalTitle")}
                count={grouped.userGlobal.length}
                actions={
                  firstSection === "global" ? refreshIconButton : undefined
                }
              />
              {grouped.userGlobal.length > 0 ? (
                renderRuleCard(grouped.userGlobal, "rules-global-section")
              ) : (
                <SettingsDashedEmptyState
                  testId="rules-global-empty"
                  title={t("extensions.rules.emptyGlobalTitle")}
                  description={emptyGlobalDescription}
                />
              )}
            </section>
          )}
        </div>
      )}

      <RuleDetailDialog
        rule={selectedRule}
        onClose={() => setSelectedRuleId(null)}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}

// Connected Settings -> Rules container bound to app navigation and workspace scope.
export function RulesSection({
  embedded = false,
  searchQuery,
}: {
  embedded?: boolean;
  searchQuery?: string;
} = {}) {
  const {
    workspaces,
    validWorkspaceId,
    setSelectedWorkspaceId,
    providerInstances,
    defaultProviderId,
    effectiveProviderId,
    setSelectedProviderId,
    snapshot,
    isFetching,
    refresh,
  } = useExtensionsScope();

  return (
    <RulesSectionBody
      workspaces={workspaces}
      selectedWorkspaceId={validWorkspaceId}
      onSelectWorkspace={setSelectedWorkspaceId}
      providerInstances={providerInstances}
      selectedProviderInstanceId={effectiveProviderId}
      defaultProviderInstanceId={defaultProviderId}
      onSelectProviderInstance={setSelectedProviderId}
      snapshot={snapshot}
      isFetching={isFetching}
      onRefresh={() => {
        void refresh().catch((error) => {
          appToast.errorFromUnknown(error, "errors.refreshExtensionsFailed");
        });
      }}
      onOpenFile={(params) => void openWorkspaceExtensionFile(params)}
      embedded={embedded}
      searchQuery={searchQuery}
    />
  );
}
