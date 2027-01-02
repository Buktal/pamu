/**
 * Settings -> Skills view.
 * Renders scope/agent selectors, search, domain-scoped discovery diagnostics, canonical
 * `.agents/skills` local folder/`.zip` import controls, grouped workspace/global/native skill
 * cards, per-skill enable switches, conflict confirmation, and OS Trash uninstall dialogs.
 */
import type {
  ProviderInstanceConfig,
  RemoteSkillCatalogItem,
  SkillEntry,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { Globe } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { setWorkspaceExtensionOverride } from "@/agent/extensions";
import { Button } from "@/components/Button";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { toggleDisabledUserSkillList } from "@/lib/skillUtils";
import { appToast, useSettingsStore } from "@/state";
import { ExtensionsRefreshButton } from "./ExtensionDetailParts";
import { ExtensionsDiagnosticsAlert } from "./ExtensionsDiagnosticsAlert";
import { ExtensionsToolbar } from "./ExtensionsToolbar";
import {
  type OpenExtensionFileTarget,
  openWorkspaceExtensionFile,
} from "./extensionFileOpener";
import {
  filterSkillDiagnostics,
  filterSkills,
  type GroupedSkills,
  groupSkills,
} from "./skillHelpers";
import {
  type PendingSkillConflict,
  RemoteSkillInstallDialog,
  type RemoteSkillInstallMode,
  type RemoteSkillRepoInput,
  SkillConflictDialog,
  SkillDetailDialog,
  SkillImportMenu,
  SkillRow,
  SkillUninstallDialog,
  useSkillManagement,
} from "./skills";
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
  busy?: boolean;
  onRefresh: () => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
  disabledUserSkills?: readonly string[];
  onToggleUserSkill?: (skillName: string) => void;
  onToggleWorkspaceSkill?: (params: {
    workspaceId: string;
    skillName: string;
    enabled: boolean;
  }) => void;
  onImportFolder?: () => void;
  onImportArchive?: () => void;
  onOpenRemoteInstall?: (mode: RemoteSkillInstallMode) => void;
  remoteDialogMode?: RemoteSkillInstallMode | null;
  installingRemoteKey?: string | null;
  onCloseRemoteInstall?: () => void;
  onInstallFromDirectoryItem?: (item: RemoteSkillCatalogItem) => void;
  onInstallFromRepository?: (input: RemoteSkillRepoInput) => void;
  onSyncSkill?: (skill: SkillEntry) => void;
  onUninstallSkill?: (skill: SkillEntry) => void;
  pendingConflict?: PendingSkillConflict | null;
  onConfirmConflict?: () => void;
  onDismissConflict?: () => void;
  pendingUninstall?: SkillEntry | null;
  onConfirmUninstall?: () => void;
  onDismissUninstall?: () => void;
}

interface SkillsGroupListProps {
  grouped: GroupedSkills;
  selectedWorkspaceId: string | null;
  isSearching: boolean;
  isFetching: boolean;
  busy: boolean;
  isSkillDisabled: (skill: SkillEntry) => boolean;
  onRefresh: () => void;
  onInspect: (skill: SkillEntry) => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
  onToggleUserSkill?: (skillName: string) => void;
  onToggleWorkspaceSkill?: (params: {
    workspaceId: string;
    skillName: string;
    enabled: boolean;
  }) => void;
  onImportFolder?: () => void;
  onImportArchive?: () => void;
  onOpenRemoteInstall?: (mode: RemoteSkillInstallMode) => void;
  onSyncSkill?: (skill: SkillEntry) => void;
  onUninstallSkill?: (skill: SkillEntry) => void;
}

// Renders grouped workspace, global, and provider-native skill sections with at most one filled CTA.
function SkillsGroupList({
  grouped,
  selectedWorkspaceId,
  isSearching,
  isFetching,
  busy,
  isSkillDisabled,
  onRefresh,
  onInspect,
  onOpenFile,
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  onImportFolder,
  onImportArchive,
  onOpenRemoteInstall,
  onSyncSkill,
  onUninstallSkill,
}: SkillsGroupListProps) {
  const { t } = useTranslation();
  const canImport = Boolean(onImportFolder && onImportArchive);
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
  const activeScope: "workspace" | "global" =
    selectedWorkspaceId !== null ? "workspace" : "global";
  const showHeaderImport =
    canImport &&
    !isSearching &&
    ((activeScope === "workspace" && grouped.workspace.length > 0) ||
      (activeScope === "global" && grouped.userGlobal.length > 0));

  const renderHeaderActions = (section: "workspace" | "global" | "native") => {
    const showRefresh = firstSection === section;
    const showImport = showHeaderImport && activeScope === section;
    if (!showRefresh && !showImport) return undefined;
    return (
      <>
        {showRefresh && (
          <ExtensionsRefreshButton
            isFetching={isFetching}
            testId="skills-refresh-btn"
            onRefresh={onRefresh}
          />
        )}
        {showImport && onOpenRemoteInstall && (
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid="skills-discover-btn"
            onClick={() => onOpenRemoteInstall("directory")}
          >
            <Globe data-icon="inline-start" />
            {t("remoteSkills.discoverAction")}
          </Button>
        )}
        {showImport && onImportFolder && onImportArchive && (
          <SkillImportMenu
            variant="outline"
            testId="skills-import-btn"
            disabled={busy}
            onImportFolder={onImportFolder}
            onImportArchive={onImportArchive}
            onOpenRemoteInstall={onOpenRemoteInstall}
          />
        )}
      </>
    );
  };

  const renderSkillCard = (items: readonly SkillEntry[], testId: string) => (
    <SettingsCard testId={testId} className="divide-border/50">
      {items.map((skill) => (
        <SkillRow
          key={skill.id}
          skill={skill}
          disabled={isSkillDisabled(skill)}
          busy={busy}
          onInspect={onInspect}
          onOpenFile={onOpenFile}
          onToggleUserSkill={onToggleUserSkill}
          onToggleWorkspaceSkill={onToggleWorkspaceSkill}
          onSyncSkill={onSyncSkill}
          onUninstallSkill={onUninstallSkill}
        />
      ))}
    </SettingsCard>
  );

  const emptyImportCta =
    canImport && onImportFolder && onImportArchive ? (
      <>
        {onOpenRemoteInstall && (
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid="skills-empty-discover-btn"
            onClick={() => onOpenRemoteInstall("directory")}
          >
            <Globe data-icon="inline-start" />
            {t("remoteSkills.discoverAction")}
          </Button>
        )}
        <SkillImportMenu
          variant="default"
          testId="skills-empty-import-btn"
          disabled={busy}
          onImportFolder={onImportFolder}
          onImportArchive={onImportArchive}
          onOpenRemoteInstall={onOpenRemoteInstall}
        />
      </>
    ) : undefined;

  return (
    <div className="flex flex-col gap-6">
      {showWorkspaceSection && (
        <section className="flex flex-col gap-3">
          <SettingsResourceGroupHeader
            title={t("extensions.skills.sectionWorkspaceTitle")}
            count={grouped.workspace.length}
            actions={renderHeaderActions("workspace")}
          />
          {grouped.workspace.length > 0 ? (
            renderSkillCard(grouped.workspace, "skills-workspace-section")
          ) : (
            <SettingsDashedEmptyState
              testId="skills-workspace-empty"
              title={t("extensions.skills.emptyWorkspaceTitle")}
              description={t("extensions.skills.emptyWorkspaceDescription")}
              action={emptyImportCta}
            />
          )}
        </section>
      )}

      {showGlobalSection && (
        <section className="flex flex-col gap-3">
          <SettingsResourceGroupHeader
            title={t("extensions.skills.sectionGlobalTitle")}
            count={grouped.userGlobal.length}
            actions={renderHeaderActions("global")}
          />
          {grouped.userGlobal.length > 0 ? (
            renderSkillCard(grouped.userGlobal, "skills-global-section")
          ) : (
            <SettingsDashedEmptyState
              testId="skills-global-empty"
              title={t("extensions.skills.emptyGlobalTitle")}
              description={t("extensions.skills.emptyGlobalDescription")}
              action={activeScope === "global" ? emptyImportCta : undefined}
            />
          )}
        </section>
      )}

      {showNativeSection && (
        <section className="flex flex-col gap-3">
          <SettingsResourceGroupHeader
            title={t("extensions.skills.sectionNativeTitle")}
            count={grouped.providerNative.length}
            actions={renderHeaderActions("native")}
          />
          {renderSkillCard(grouped.providerNative, "skills-native-section")}
        </section>
      )}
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
  busy = false,
  onRefresh,
  onOpenFile,
  disabledUserSkills = [],
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  onImportFolder,
  onImportArchive,
  onOpenRemoteInstall,
  remoteDialogMode = null,
  installingRemoteKey = null,
  onCloseRemoteInstall,
  onInstallFromDirectoryItem,
  onInstallFromRepository,
  onSyncSkill,
  onUninstallSkill,
  pendingConflict = null,
  onConfirmConflict,
  onDismissConflict,
  pendingUninstall = null,
  onConfirmUninstall,
  onDismissUninstall,
}: SkillsSectionBodyProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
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
  const activeWorkspace = selectedWorkspaceId
    ? (workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null)
    : null;
  const targetScopeLabel = activeWorkspace
    ? t("remoteSkills.targetScopeWorkspace", {
        name: activeWorkspace.name,
      })
    : t("remoteSkills.targetScopeGlobal");

  return (
    <div data-testid="skills-section" className="flex flex-col gap-6">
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
        onSearchQueryChange={setSearchQuery}
        searchPlaceholder={t("extensions.skills.searchPlaceholder")}
        searchAriaLabel={t("extensions.skills.searchLabel")}
      />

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
        <SkillsGroupList
          grouped={grouped}
          selectedWorkspaceId={selectedWorkspaceId}
          isSearching={isSearching}
          isFetching={isFetching}
          busy={busy}
          isSkillDisabled={isSkillDisabled}
          onRefresh={onRefresh}
          onInspect={(item) => setSelectedSkillId(item.id)}
          onOpenFile={onOpenFile}
          onToggleUserSkill={onToggleUserSkill}
          onToggleWorkspaceSkill={onToggleWorkspaceSkill}
          onImportFolder={onImportFolder}
          onImportArchive={onImportArchive}
          onOpenRemoteInstall={onOpenRemoteInstall}
          onSyncSkill={onSyncSkill}
          onUninstallSkill={onUninstallSkill}
        />
      )}

      <SkillDetailDialog
        skill={selectedSkill}
        disabled={selectedSkill ? isSkillDisabled(selectedSkill) : false}
        busy={busy}
        onClose={() => setSelectedSkillId(null)}
        onOpenFile={onOpenFile}
        onSyncSkill={onSyncSkill}
      />

      <SkillConflictDialog
        conflict={pendingConflict}
        busy={busy}
        onClose={() => onDismissConflict?.()}
        onConfirm={() => onConfirmConflict?.()}
      />

      <SkillUninstallDialog
        skill={pendingUninstall}
        busy={busy}
        onClose={() => onDismissUninstall?.()}
        onConfirm={() => onConfirmUninstall?.()}
      />

      {onOpenRemoteInstall && (
        <RemoteSkillInstallDialog
          mode={remoteDialogMode}
          onModeChange={onOpenRemoteInstall}
          targetScopeLabel={targetScopeLabel}
          busy={busy}
          installingItemId={installingRemoteKey}
          onClose={() => onCloseRemoteInstall?.()}
          onInstallDirectoryItem={(item) => onInstallFromDirectoryItem?.(item)}
          onInstallRepository={(input) => onInstallFromRepository?.(input)}
        />
      )}
    </div>
  );
}

// Connected Settings -> Skills container bound to app navigation, settings, and skill management.
export function SkillsSection() {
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
  const management = useSkillManagement({
    selectedWorkspaceId: validWorkspaceId,
    refresh,
  });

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
      busy={management.busy}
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
      onImportFolder={management.importFromFolder}
      onImportArchive={management.importFromArchive}
      onOpenRemoteInstall={management.openRemoteInstall}
      remoteDialogMode={management.remoteDialogMode}
      installingRemoteKey={management.installingRemoteKey}
      onCloseRemoteInstall={management.closeRemoteInstall}
      onInstallFromDirectoryItem={management.installFromDirectoryItem}
      onInstallFromRepository={management.installFromRepository}
      onSyncSkill={management.syncCanonicalSkill}
      onUninstallSkill={management.requestUninstall}
      pendingConflict={management.pendingConflict}
      onConfirmConflict={management.confirmPendingConflict}
      onDismissConflict={management.dismissConflict}
      pendingUninstall={management.pendingUninstall}
      onConfirmUninstall={management.confirmPendingUninstall}
      onDismissUninstall={management.dismissUninstall}
    />
  );
}
