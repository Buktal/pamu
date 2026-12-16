/**
 * Settings -> Extensions -> Rules & Skills read-only view.
 * Shows scope switcher (User Global / registered workspaces), collapsible discovery diagnostics,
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
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Folder,
  Globe,
  RefreshCw,
  Search,
  Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { setWorkspaceExtensionOverride } from "@/agent/extensions";
import { openInExternalEditor } from "@/agent/shell";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toggleDisabledUserSkillList } from "@/lib/skillUtils";
import { appToast, useSettingsStore } from "@/state";
import { ExtensionsProviderSelector } from "./ExtensionsProviderSelector";
import { filterRulesAndSkills, summarizeDiagnostics } from "./skillHelpers";
import { useExtensionsScope } from "./useWorkspaceExtensions";

export type OpenExtensionFileTarget =
  | { workspaceId: string; relativePath: string }
  | { userExtensionPath: string };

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

// Renders one semantic pill badge for scope, effectiveness, or shadowing status.
function ExtensionBadge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "success" | "warning" | "destructive" | "info";
  children: React.ReactNode;
}) {
  const toneClass =
    tone === "success"
      ? "bg-success-surface text-success-surface-foreground"
      : tone === "warning"
        ? "bg-warning-surface text-warning-surface-foreground"
        : tone === "destructive"
          ? "bg-destructive-surface text-destructive-surface-foreground"
          : tone === "info"
            ? "bg-info-surface text-info-surface-foreground"
            : "bg-surface text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
        toneClass,
      )}
    >
      {children}
    </span>
  );
}

// Collapsible amber banner surfacing isolated rule/skill read or Frontmatter parse diagnostics.
function DiagnosticsCollapsibleBanner({
  diagnostics,
}: {
  diagnostics: readonly ExtensionDiscoveryDiagnostic[];
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const counts = summarizeDiagnostics(diagnostics);
  if (counts.total === 0) return null;

  return (
    <div
      data-testid="extensions-diagnostics-banner"
      className="rounded-xl border border-border-subtle bg-warning-surface text-warning-surface-foreground"
    >
      <Pressable
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium"
      >
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" />
        )}
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>
          {t("extensions.diagnosticsBanner", {
            errors: counts.errors,
            warnings: counts.warnings,
          })}
        </span>
      </Pressable>
      {expanded && (
        <ul className="flex flex-col gap-1.5 border-t border-border-subtle px-4 py-3 text-xs">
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
      )}
    </div>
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
    <div className="flex min-w-0 flex-1 items-start gap-3">
      <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface text-muted-foreground">
        <FileText className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-base font-medium text-foreground">
            {rule.title}
          </span>
          <ExtensionBadge tone="neutral">
            {t(`extensions.scopeBadge.${rule.scope}`)}
          </ExtensionBadge>
          <ExtensionBadge tone={effectivenessTone}>
            {t(`extensions.effectivenessBadge.${rule.effectiveness}`)}
          </ExtensionBadge>
          {rule.truncated && (
            <ExtensionBadge tone="warning">
              {t("extensions.rulePreviewTruncated")}
            </ExtensionBadge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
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
          <p className="text-xs text-destructive">{rule.diagnostic}</p>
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

  return (
    <div
      data-testid={`skill-row-${skill.id}`}
      className="flex w-full items-center gap-3 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface text-muted-foreground">
          <Sparkles className="size-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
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
            <ExtensionBadge tone="neutral">
              {t(`extensions.scopeBadge.${skill.scope}`)}
            </ExtensionBadge>
            {disabled && (
              <ExtensionBadge tone="warning">
                {t("extensions.skillDisabledBadge")}
              </ExtensionBadge>
            )}
            {skill.shadowsUserGlobal && (
              <ExtensionBadge tone="info">
                {t("extensions.shadowsUserGlobal")}
              </ExtensionBadge>
            )}
            {skill.shadowedByWorkspace && (
              <ExtensionBadge tone="warning">
                {t("extensions.shadowedByWorkspace")}
              </ExtensionBadge>
            )}
          </div>
          {skill.description && (
            <p className="line-clamp-2 text-sm text-muted-foreground">
              {skill.description}
            </p>
          )}
          <span className="truncate font-mono text-xs text-subtle-foreground">
            {skill.displayPath ?? skill.sourceLabel}
          </span>
        </div>
      </div>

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
  const activeWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId);
  const disabledUserSkillSet = useMemo(
    () => new Set(disabledUserSkills),
    [disabledUserSkills],
  );

  const filtered = useMemo(
    () => filterRulesAndSkills(snapshot.rules, snapshot.skills, searchQuery),
    [searchQuery, snapshot.rules, snapshot.skills],
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {t("extensions.rulesAndSkillsTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t("extensions.rulesAndSkillsDescription")}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={t("extensions.scopeSelectorLabel")}
                  data-testid="extensions-scope-selector"
                  className="h-8 gap-2 bg-surface px-3 font-normal"
                />
              }
            >
              {activeWorkspace ? (
                <Folder className="size-3.5 text-muted-foreground" />
              ) : (
                <Globe className="size-3.5 text-muted-foreground" />
              )}
              <span className="max-w-44 truncate">
                {activeWorkspace
                  ? activeWorkspace.name
                  : t("extensions.scopeUserGlobal")}
              </span>
              <ChevronDown className="size-3.5 text-subtle-foreground" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent
              align="start"
              side="bottom"
              sideOffset={6}
              className="w-56 rounded-lg p-1.5"
            >
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  onClick={() => onSelectWorkspace(null)}
                  className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                >
                  <span className="inline-flex items-center gap-2">
                    <Globe className="size-3.5 text-muted-foreground" />
                    <span>{t("extensions.scopeUserGlobal")}</span>
                  </span>
                  {selectedWorkspaceId === null && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </AppDropdownMenuItem>
                {workspaces.map((ws) => (
                  <AppDropdownMenuItem
                    key={ws.id}
                    onClick={() => onSelectWorkspace(ws.id)}
                    className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{ws.name}</span>
                    </span>
                    {selectedWorkspaceId === ws.id && (
                      <Check className="size-3.5 shrink-0 text-foreground" />
                    )}
                  </AppDropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </AppDropdownMenuContent>
          </DropdownMenu>

          <ExtensionsProviderSelector
            instances={providerInstances}
            selectedInstanceId={selectedProviderInstanceId}
            defaultInstanceId={defaultProviderInstanceId}
            onSelectInstance={onSelectProviderInstance}
          />

          <span className="text-sm text-muted-foreground">
            {t("extensions.summaryCounts", {
              rules: snapshot.rules.length,
              skills: snapshot.skills.length,
            })}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <AppInputGroup className="w-52 border-border bg-input">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t("extensions.searchPlaceholder")}
              aria-label={t("extensions.searchLabel")}
            />
          </AppInputGroup>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={t("extensions.refresh")}
            disabled={isFetching}
            onClick={onRefresh}
          >
            <RefreshCw
              className={cn("size-3.5", isFetching && "animate-spin")}
            />
          </Button>
        </div>
      </div>

      <DiagnosticsCollapsibleBanner diagnostics={snapshot.diagnostics} />

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-medium text-foreground">
            {t("extensions.rulesSectionTitle")} ({filtered.rules.length})
          </h2>
          {snapshot.rulesTruncated && (
            <span className="text-xs text-warning-surface-foreground">
              {t("extensions.rulesTruncatedHint")}
            </span>
          )}
        </div>
        <div className="flex flex-col divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
          {filtered.rules.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.rulesEmpty")}
            </p>
          ) : (
            filtered.rules.map((rule) => (
              <ProjectRuleRow
                key={rule.id}
                rule={rule}
                onOpenFile={onOpenFile}
              />
            ))
          )}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-medium text-foreground">
            {t("extensions.skillsSectionTitle")} ({filtered.skills.length})
          </h2>
          {snapshot.skillsTruncated && (
            <span className="text-xs text-warning-surface-foreground">
              {t("extensions.skillsTruncatedHint")}
            </span>
          )}
        </div>
        <div className="flex flex-col divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
          {filtered.skills.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.skillsEmpty")}
            </p>
          ) : (
            filtered.skills.map((skill) => (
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
            ))
          )}
        </div>
      </section>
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
