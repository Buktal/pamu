/**
 * Settings -> Extensions -> Rules & Skills view.
 * Shows the scope switcher (global / registered workspaces), a flat discovery diagnostics alert,
 * project rules with provider effectiveness badges, skills with workspace-over-user shadowing,
 * and one-click opening of original workspace files with an external application.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  ProviderInstanceConfig,
  SkillEntry,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { setWorkspaceExtensionOverride } from "@/agent/extensions";
import { openInExternalEditor } from "@/agent/shell";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { toggleDisabledUserSkillList } from "@/lib/skillUtils";
import { appToast, useSettingsStore } from "@/state";
import { ExtensionsToolbar } from "./ExtensionsToolbar";
import { filterRulesAndSkills, summarizeDiagnostics } from "./skillHelpers";
import { useExtensionsScope } from "./useWorkspaceExtensions";

export type OpenExtensionFileTarget =
  { workspaceId: string; relativePath: string } | { userExtensionPath: string };

export interface RulesAndSkillsSectionBodyProps {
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
}

// Opens the original file in the user's preferred external editor (falling back to OS default) without changing navigation.
export async function openWorkspaceExtensionFile(
  params: Parameters<typeof openInExternalEditor>[0],
): Promise<void> {
  try {
    await openInExternalEditor(params);
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
  }
}

// Collapsible 1-line warning alert summarizing isolated rule/skill discovery diagnostics.
function DiagnosticsAlert({
  diagnostics,
}: {
  diagnostics: readonly ExtensionDiscoveryDiagnostic[];
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const counts = summarizeDiagnostics(diagnostics);
  if (counts.total === 0) return null;

  return (
    <StatusAlert
      tone="warning"
      density="compact"
      data-testid="extensions-diagnostics-banner"
      icon={<AlertTriangle />}
      title={t("extensions.diagnosticsBanner", {
        errors: counts.errors,
        warnings: counts.warnings,
      })}
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          data-testid="extensions-diagnostics-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          className="shrink-0 gap-1"
        >
          {expanded ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
          <span>
            {expanded
              ? t("extensions.diagnosticsHideDetails")
              : t("extensions.diagnosticsShowDetails")}
          </span>
        </Button>
      }
      description={
        expanded ? (
          <ul className="mt-1 flex max-h-40 flex-col gap-1 overflow-y-auto [scrollbar-gutter:stable]">
            {diagnostics.map((item, index) => (
              <li
                key={`${item.code}-${item.path ?? index}`}
                className="flex flex-wrap items-baseline gap-2"
              >
                <span className="font-mono font-medium">
                  {item.path ?? item.code}
                </span>
                <span className="text-muted-foreground">{item.message}</span>
              </li>
            ))}
          </ul>
        ) : undefined
      }
    />
  );
}

// Resolves an open-in-external-editor target for workspace or allowlisted user-global extension files.
function resolveExtensionFileTarget(params: {
  scope: string;
  workspaceId: string | null;
  relativePath: string | null;
  displayPath: string | null;
}): OpenExtensionFileTarget | null {
  if (params.workspaceId && params.relativePath) {
    return {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    };
  }
  if (params.scope === "user_global" && params.displayPath?.startsWith("~/")) {
    return { userExtensionPath: params.displayPath };
  }
  return null;
}

// Renders one read-only project rule row with attribution badges and an optional external-file action.
function ProjectRuleRow({
  rule,
  onOpenFile,
}: {
  rule: ProjectRuleEntry;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}) {
  const { t } = useTranslation();
  const openTarget = resolveExtensionFileTarget({
    scope: rule.scope,
    workspaceId: rule.workspaceId,
    relativePath: rule.relativePath,
    displayPath: rule.displayPath,
  });
  const canOpen = openTarget !== null;
  const effectivenessTone =
    rule.effectiveness === "active"
      ? "success"
      : rule.effectiveness === "unreadable"
        ? "destructive"
        : "neutral";

  const content = (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground">
        <FileText className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-base font-medium text-foreground">
            {rule.title}
          </span>
          <StatusBadge tone="neutral">
            {t(`extensions.scopeBadge.${rule.scope}`)}
          </StatusBadge>
          <StatusBadge tone={effectivenessTone}>
            {t(`extensions.effectivenessBadge.${rule.effectiveness}`)}
          </StatusBadge>
          {rule.truncated && (
            <StatusBadge tone="warning">
              {t("extensions.rulePreviewTruncated")}
            </StatusBadge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span className="truncate font-mono">{rule.displayPath}</span>
          {rule.recognizedBy.length > 0 && (
            <span>
              {t("extensions.recognizedBy", {
                providers: rule.recognizedBy.join(", "),
              })}
            </span>
          )}
        </div>
        {rule.diagnostic && (
          <p className="text-sm text-destructive-surface-foreground">
            {rule.diagnostic}
          </p>
        )}
      </div>
      {canOpen && (
        <span
          aria-hidden="true"
          className="inline-flex shrink-0 items-center gap-1 self-center text-xs text-subtle-foreground"
        >
          <ExternalLink className="size-3.5" />
        </span>
      )}
    </div>
  );

  if (openTarget) {
    return (
      <Pressable
        type="button"
        data-testid={`rule-row-${rule.id}`}
        aria-label={`${rule.title} - ${t("extensions.openInExternalApp")}`}
        onClick={() => onOpenFile(openTarget)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover"
      >
        {content}
      </Pressable>
    );
  }

  return (
    <div
      data-testid={`rule-row-${rule.id}`}
      className="flex w-full items-center gap-3 px-4 py-3"
    >
      {content}
    </div>
  );
}

// Renders one skill row with shadowing attribution, per-skill disable toggle, and external-editor action.
function SkillRow({
  skill,
  disabled,
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  onOpenFile,
}: {
  skill: SkillEntry;
  disabled: boolean;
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

  const body = (
    <>
      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground">
        <Sparkles className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "truncate text-base font-medium",
              skill.shadowedByWorkspace || disabled
                ? "text-muted-foreground line-through"
                : "text-foreground",
            )}
          >
            {skill.name}
          </span>
          <StatusBadge tone="neutral">
            {t(`extensions.scopeBadge.${skill.scope}`)}
          </StatusBadge>
          {disabled && (
            <StatusBadge tone="warning">
              {t("extensions.skillDisabledBadge")}
            </StatusBadge>
          )}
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
        {skill.description && (
          <p className="line-clamp-1 text-sm text-muted-foreground">
            {skill.description}
          </p>
        )}
        <span className="truncate font-mono text-xs text-subtle-foreground">
          {skill.displayPath ?? skill.sourceLabel}
        </span>
      </div>
    </>
  );

  return (
    <div
      data-testid={`skill-row-${skill.id}`}
      className="flex w-full items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-hover"
    >
      {openTarget ? (
        <Pressable
          type="button"
          aria-label={`${skill.name} - ${t("extensions.openInExternalApp")}`}
          onClick={() => onOpenFile(openTarget)}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left"
        >
          {body}
        </Pressable>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3">{body}</div>
      )}

      <div className="flex shrink-0 items-center gap-2">
        {skill.scope === "user_global" && onToggleUserSkill && (
          <ToggleSwitch
            testId={`skill-toggle-${skill.name}`}
            checked={!disabled}
            onCheckedChange={() => onToggleUserSkill(skill.name)}
            ariaLabel={t("extensions.toggleUserSkillLabel", {
              name: skill.name,
            })}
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
            />
          )}
        {openTarget && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid={`skill-open-${skill.id}`}
            aria-label={`${skill.name} - ${t("extensions.openInExternalApp")}`}
            title={t("extensions.openInExternalApp")}
            onClick={() => onOpenFile(openTarget)}
            className="text-muted-foreground hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

// Pure presentational body exported for deterministic unit testing and SettingsView integration.
export function RulesAndSkillsSectionBody({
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
}: RulesAndSkillsSectionBodyProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTab, setActiveTab] = useState<"all" | "rules" | "skills">("all");
  const disabledUserSkillSet = useMemo(
    () => new Set(disabledUserSkills),
    [disabledUserSkills],
  );

  const filtered = useMemo(
    () => filterRulesAndSkills(snapshot.rules, snapshot.skills, searchQuery),
    [searchQuery, snapshot.rules, snapshot.skills],
  );
  const showRules = activeTab !== "skills" && filtered.rules.length > 0;
  const showSkills = activeTab !== "rules" && filtered.skills.length > 0;
  const emptyTitle =
    searchQuery.trim().length > 0
      ? t("extensions.noMatchingResults")
      : activeTab === "rules"
        ? t("extensions.rulesEmpty")
        : activeTab === "skills"
          ? t("extensions.skillsEmpty")
          : t("extensions.rulesAndSkillsEmpty");

  return (
    <div className="flex flex-col gap-6">
      <SettingsPageHeader
        title={t("extensions.rulesAndSkillsTitle")}
        description={t("extensions.rulesAndSkillsDescription")}
      />

      <ExtensionsToolbar
        workspaces={workspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        onSelectWorkspace={onSelectWorkspace}
        scopeTestId="extensions-scope-selector"
        providerInstances={providerInstances}
        selectedProviderInstanceId={selectedProviderInstanceId}
        defaultProviderInstanceId={defaultProviderInstanceId}
        onSelectProviderInstance={onSelectProviderInstance}
        filterSlot={
          <SegmentedControl<"all" | "rules" | "skills">
            value={activeTab}
            onValueChange={setActiveTab}
            ariaLabel={t("extensions.filterTabAriaLabel")}
            size="sm"
            options={[
              {
                value: "all",
                label: t("extensions.filterTabAll"),
                testId: "extensions-filter-tab-all",
              },
              {
                value: "rules",
                label: `${t("extensions.rulesSectionTitle")} (${filtered.rules.length})`,
                testId: "extensions-filter-tab-rules",
              },
              {
                value: "skills",
                label: `${t("extensions.skillsSectionTitle")} (${filtered.skills.length})`,
                testId: "extensions-filter-tab-skills",
              },
            ]}
          />
        }
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        searchPlaceholder={t("extensions.searchPlaceholder")}
        searchAriaLabel={t("extensions.searchLabel")}
        isFetching={isFetching}
        onRefresh={onRefresh}
      />

      <DiagnosticsAlert diagnostics={snapshot.diagnostics} />

      {!showRules && !showSkills ? (
        <EmptyState
          data-testid="extensions-rules-skills-empty"
          title={emptyTitle}
        />
      ) : (
        <>
          {showRules && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="flex h-7 items-center gap-1.5 text-base font-medium text-foreground">
                  <span>{t("extensions.rulesSectionTitle")}</span>
                  <span className="text-sm font-normal text-muted-foreground">
                    {filtered.rules.length}
                  </span>
                </h2>
                {snapshot.rulesTruncated && (
                  <span className="text-sm text-warning-surface-foreground">
                    {t("extensions.rulesTruncatedHint")}
                  </span>
                )}
              </div>
              <div className="divide-y divide-border/50 overflow-hidden rounded-xl bg-surface">
                {filtered.rules.map((rule) => (
                  <ProjectRuleRow
                    key={rule.id}
                    rule={rule}
                    onOpenFile={onOpenFile}
                  />
                ))}
              </div>
            </section>
          )}

          {showSkills && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="flex h-7 items-center gap-1.5 text-base font-medium text-foreground">
                  <span>{t("extensions.skillsSectionTitle")}</span>
                  <span className="text-sm font-normal text-muted-foreground">
                    {filtered.skills.length}
                  </span>
                </h2>
                {snapshot.skillsTruncated && (
                  <span className="text-sm text-warning-surface-foreground">
                    {t("extensions.skillsTruncatedHint")}
                  </span>
                )}
              </div>
              <div className="divide-y divide-border/50 overflow-hidden rounded-xl bg-surface">
                {filtered.skills.map((skill) => (
                  <SkillRow
                    key={skill.id}
                    skill={skill}
                    disabled={
                      skill.scope === "workspace"
                        ? skill.disabledInWorkspace
                        : skill.scope === "user_global" &&
                          disabledUserSkillSet.has(skill.name)
                    }
                    onToggleUserSkill={onToggleUserSkill}
                    onToggleWorkspaceSkill={onToggleWorkspaceSkill}
                    onOpenFile={onOpenFile}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

// Connected Settings -> Extensions -> Rules & Skills container bound to app navigation and settings stores.
export function RulesAndSkillsSection() {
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
    <RulesAndSkillsSectionBody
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
          itemKey: skillName,
          enabled,
        })
          .then(() => refresh())
          .catch((error) => {
            appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
          });
      }}
    />
  );
}
