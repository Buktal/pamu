/**
 * Settings -> Skills view.
 * Shows scope/agent selectors, search, domain-scoped discovery diagnostics, grouped workspace,
 * global, and provider-native skill cards, a read-only detail dialog, per-skill enable switches,
 * and direct opening of original SKILL.md files in an external editor.
 */
import type {
  ProviderInstanceConfig,
  SkillEntry,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import { ExternalLink, WandSparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { setWorkspaceExtensionOverride } from "@/agent/extensions";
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
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { toggleDisabledUserSkillList } from "@/lib/skillUtils";
import { appToast, useSettingsStore } from "@/state";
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
  filterSkillDiagnostics,
  filterSkills,
  groupSkills,
} from "./skillHelpers";
import { useExtensionsScope } from "./useWorkspaceExtensions";

export interface SkillsSectionBodyProps {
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
  disabledUserSkills?: readonly string[];
  onToggleUserSkill?: (skillName: string) => void;
  onToggleWorkspaceSkill?: (params: {
    workspaceId: string;
    skillName: string;
    enabled: boolean;
  }) => void;
  embedded?: boolean;
  searchQuery?: string;
}

// Read-only detail dialog inspecting one skill's full description, metadata, and file path.
function SkillDetailDialog({
  skill,
  disabled,
  onClose,
  onOpenFile,
}: {
  skill: SkillEntry | null;
  disabled: boolean;
  onClose: () => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}) {
  const { t } = useTranslation();
  const openTarget = skill
    ? resolveExtensionFileTarget({
        scope: skill.scope,
        workspaceId: skill.workspaceId,
        relativePath: skill.relativePath,
        displayPath: skill.displayPath,
      })
    : null;
  const statusText = skill
    ? skill.shadowedByWorkspace
      ? t("extensions.shadowedByWorkspace")
      : disabled
        ? t("extensions.detail.disabled")
        : t("extensions.detail.enabled")
    : "";

  return (
    <Dialog
      open={skill !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[min(80vh,640px)] flex-col gap-0 overflow-hidden p-0 max-w-xl">
        {skill && (
          <>
            <AppDialogHeader flush>
              <AppDialogTitle className="truncate">{skill.name}</AppDialogTitle>
            </AppDialogHeader>

            <AppDialogBody className="space-y-5 px-5 py-4 [scrollbar-gutter:auto]">
              <div className="space-y-1.5">
                <div className="text-sm font-medium text-foreground">
                  {t("extensions.detail.description")}
                </div>
                <p className="m-0 whitespace-pre-wrap text-base leading-relaxed text-muted-foreground">
                  {skill.description || t("extensions.skills.noDescription")}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-x-6 gap-y-3.5">
                <ExtensionDetailField
                  label={t("extensions.detail.scope")}
                  value={t(`extensions.scopeBadge.${skill.scope}`)}
                />
                <ExtensionDetailField
                  label={t("extensions.detail.status")}
                  value={statusText}
                />
                {skill.recognizedBy.length > 0 && (
                  <ExtensionDetailField
                    label={t("extensions.detail.recognizedBy")}
                    value={skill.recognizedBy
                      .map(providerDisplayLabel)
                      .join(", ")}
                  />
                )}
                <ExtensionDetailField
                  label={t("extensions.detail.source")}
                  value={skill.sourceLabel}
                  mono
                />
                {skill.displayPath && (
                  <ExtensionDetailPathField
                    label={t("extensions.detail.path")}
                    displayPath={skill.displayPath}
                    openTarget={openTarget}
                    onOpenFile={onOpenFile}
                  />
                )}
              </div>
            </AppDialogBody>
          </>
        )}
      </AppDialogContent>
    </Dialog>
  );
}

// Renders one clean two-line skill row with shadowing badges, detail trigger, editor action, and toggle.
function SkillRow({
  skill,
  disabled,
  onInspect,
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  onOpenFile,
}: {
  skill: SkillEntry;
  disabled: boolean;
  onInspect: (skill: SkillEntry) => void;
  onToggleUserSkill?: (skillName: string) => void;
  onToggleWorkspaceSkill?: (params: {
    workspaceId: string;
    skillName: string;
    enabled: boolean;
  }) => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}) {
  const { t } = useTranslation();
  const openTarget = resolveExtensionFileTarget({
    scope: skill.scope,
    workspaceId: skill.workspaceId,
    relativePath: skill.relativePath,
    displayPath: skill.displayPath,
  });
  const workspaceId = skill.workspaceId;

  return (
    <div
      data-testid={`skill-row-${skill.id}`}
      className="flex w-full items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        data-testid={`skill-detail-trigger-${skill.id}`}
        onClick={() => onInspect(skill)}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left"
      >
        <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground">
          <WandSparkles className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "truncate text-base font-medium",
                skill.shadowedByWorkspace
                  ? "text-muted-foreground line-through"
                  : disabled
                    ? "text-muted-foreground"
                    : "text-foreground",
              )}
            >
              {skill.name}
            </span>
            {skill.shadowsUserGlobal && (
              <StatusBadge tone="info">
                {t("extensions.shadowsUserGlobal")}
              </StatusBadge>
            )}
            {skill.shadowedByWorkspace && (
              <StatusBadge tone="warning">
                {t("extensions.shadowedByWorkspace")}
              </StatusBadge>
            )}
          </div>
          <p className="m-0 mt-0.5 truncate text-sm text-subtle-foreground">
            {skill.description || t("extensions.skills.noDescription")}
          </p>
        </div>
      </Pressable>

      <div className="flex shrink-0 items-center gap-1.5">
        {openTarget && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid={`skill-open-${skill.id}`}
                  aria-label={`${skill.name} - ${t("extensions.openInExternalApp")}`}
                  onClick={() => onOpenFile(openTarget)}
                  className="text-muted-foreground hover:text-foreground"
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
        {skill.scope === "user_global" && onToggleUserSkill && (
          <ToggleSwitch
            testId={`skill-toggle-${skill.name}`}
            checked={!disabled}
            onCheckedChange={() => onToggleUserSkill(skill.name)}
            ariaLabel={t("extensions.toggleUserSkillLabel", {
              name: skill.name,
            })}
            className="ml-1"
          />
        )}
        {skill.scope === "workspace" &&
          onToggleWorkspaceSkill &&
          workspaceId && (
            <ToggleSwitch
              testId={`workspace-skill-toggle-${skill.name}`}
              checked={!disabled}
              onCheckedChange={(checked) =>
                onToggleWorkspaceSkill({
                  workspaceId,
                  skillName: skill.name,
                  enabled: checked,
                })
              }
              ariaLabel={t("extensions.toggleWorkspaceSkillLabel", {
                name: skill.name,
              })}
              className="ml-1"
            />
          )}
      </div>
    </div>
  );
}

// Pure presentational body exported for deterministic unit testing and SettingsView integration.
export function SkillsSectionBody({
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
  disabledUserSkills = [],
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  embedded = false,
  searchQuery: externalSearchQuery,
}: SkillsSectionBodyProps) {
  const { t } = useTranslation();
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const searchQuery = externalSearchQuery ?? localSearchQuery;
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);

  const disabledUserSkillSet = useMemo(
    () => new Set(disabledUserSkills),
    [disabledUserSkills],
  );
  const filteredSkills = useMemo(
    () => filterSkills(snapshot.skills, searchQuery),
    [searchQuery, snapshot.skills],
  );
  const grouped = useMemo(() => groupSkills(filteredSkills), [filteredSkills]);
  const skillDiagnostics = useMemo(
    () =>
      filterSkillDiagnostics(snapshot.diagnostics, snapshot.skillsTruncated),
    [snapshot.diagnostics, snapshot.skillsTruncated],
  );
  const isSearching = searchQuery.trim().length > 0;

  const isSkillDisabled = (skill: SkillEntry): boolean =>
    skill.scope === "workspace"
      ? skill.disabledInWorkspace
      : skill.scope === "user_global" && disabledUserSkillSet.has(skill.name);

  const selectedSkill = selectedSkillId
    ? (snapshot.skills.find((item) => item.id === selectedSkillId) ?? null)
    : null;

  const showWorkspaceSection =
    selectedWorkspaceId !== null &&
    (!isSearching || grouped.workspace.length > 0);
  const showGlobalSection =
    selectedWorkspaceId === null
      ? !isSearching || grouped.userGlobal.length > 0
      : grouped.userGlobal.length > 0;
  const showNativeSection = grouped.providerNative.length > 0;
  const firstSection = showWorkspaceSection
    ? "workspace"
    : showGlobalSection
      ? "global"
      : showNativeSection
        ? "native"
        : null;

  const refreshIconButton = (
    <ExtensionsRefreshButton
      isFetching={isFetching}
      testId="skills-refresh-btn"
      onRefresh={onRefresh}
    />
  );

  const renderSkillCard = (items: readonly SkillEntry[], testId: string) => (
    <SettingsCard testId={testId} className="divide-border/50">
      {items.map((skill) => (
        <SkillRow
          key={skill.id}
          skill={skill}
          disabled={isSkillDisabled(skill)}
          onInspect={(item) => setSelectedSkillId(item.id)}
          onToggleUserSkill={onToggleUserSkill}
          onToggleWorkspaceSkill={onToggleWorkspaceSkill}
          onOpenFile={onOpenFile}
        />
      ))}
    </SettingsCard>
  );

  return (
    <div data-testid="skills-section" className="flex flex-col gap-6">
      {!embedded && (
        <>
          <SettingsPageHeader title={t("extensions.skills.title")} />

          <ExtensionsToolbar
            workspaces={workspaces}
            selectedWorkspaceId={selectedWorkspaceId}
            onSelectWorkspace={onSelectWorkspace}
            scopeTestId="skills-scope-selector"
            providerInstances={providerInstances}
            selectedProviderInstanceId={selectedProviderInstanceId}
            defaultProviderInstanceId={defaultProviderInstanceId}
            onSelectProviderInstance={onSelectProviderInstance}
            searchQuery={searchQuery}
            onSearchQueryChange={setLocalSearchQuery}
            searchPlaceholder={t("extensions.skills.searchPlaceholder")}
            searchAriaLabel={t("extensions.skills.searchLabel")}
          />
        </>
      )}

      <ExtensionsDiagnosticsAlert
        kind="skills"
        diagnostics={skillDiagnostics}
      />

      {isSearching && filteredSkills.length === 0 ? (
        <SettingsDashedEmptyState
          testId="skills-empty-state"
          title={t("extensions.noMatchingResults")}
          action={
            <ExtensionsRefreshButton
              isFetching={isFetching}
              testId="skills-refresh-btn"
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
                title={t("extensions.skills.sectionWorkspaceTitle")}
                count={grouped.workspace.length}
                actions={
                  firstSection === "workspace" ? refreshIconButton : undefined
                }
              />
              {grouped.workspace.length > 0 ? (
                renderSkillCard(grouped.workspace, "skills-workspace-section")
              ) : (
                <SettingsDashedEmptyState
                  testId="skills-workspace-empty"
                  title={t("extensions.skills.emptyWorkspaceTitle")}
                  description={t("extensions.skills.emptyWorkspaceDescription")}
                />
              )}
            </section>
          )}

          {showGlobalSection && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.skills.sectionGlobalTitle")}
                count={grouped.userGlobal.length}
                actions={
                  firstSection === "global" ? refreshIconButton : undefined
                }
              />
              {grouped.userGlobal.length > 0 ? (
                renderSkillCard(grouped.userGlobal, "skills-global-section")
              ) : (
                <SettingsDashedEmptyState
                  testId="skills-global-empty"
                  title={t("extensions.skills.emptyGlobalTitle")}
                  description={t("extensions.skills.emptyGlobalDescription")}
                />
              )}
            </section>
          )}

          {showNativeSection && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.skills.sectionNativeTitle")}
                count={grouped.providerNative.length}
                actions={
                  firstSection === "native" ? refreshIconButton : undefined
                }
              />
              {renderSkillCard(grouped.providerNative, "skills-native-section")}
            </section>
          )}
        </div>
      )}

      <SkillDetailDialog
        skill={selectedSkill}
        disabled={selectedSkill ? isSkillDisabled(selectedSkill) : false}
        onClose={() => setSelectedSkillId(null)}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}

// Connected Settings -> Skills container bound to app navigation and settings stores.
export function SkillsSection({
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
  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
  const setDisabledUserSkills = useSettingsStore(
    (state) => state.setDisabledUserSkills,
  );

  return (
    <SkillsSectionBody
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
      disabledUserSkills={disabledUserSkills}
      onToggleUserSkill={(skillName) =>
        void setDisabledUserSkills(
          toggleDisabledUserSkillList(disabledUserSkills, skillName),
        )
      }
      onToggleWorkspaceSkill={({ workspaceId, skillName, enabled }) => {
        void setWorkspaceExtensionOverride({
          workspaceId,
          extensionKind: "skill",
          extensionKey: skillName,
          isEnabled: enabled,
        })
          .then(() => refresh())
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          });
      }}
      embedded={embedded}
      searchQuery={searchQuery}
    />
  );
}
