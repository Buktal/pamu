/**
 * Settings -> Extensions -> Rules & Skills read-only view.
 * Shows scope switcher (User Global / registered workspaces), collapsible discovery diagnostics,
 * project rules with provider effectiveness badges, skills with workspace-over-user shadowing,
 * and one-click opening of original workspace files with an external application.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  SkillEntry,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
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
import { openInExternalEditor } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { toggleDisabledUserSkillList } from "@/lib/skillUtils";
import { cn } from "@/lib/utils";
import {
  appToast,
  useNavigationStore,
  useSettingsStore,
  useWorkspacesQuery,
} from "@/state";
import { filterRulesAndSkills, summarizeDiagnostics } from "./skillHelpers";
import { useWorkspaceExtensions } from "./useWorkspaceExtensions";

export interface RulesAndSkillsSectionBodyProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  snapshot: WorkspaceExtensionsSnapshot;
  isFetching?: boolean;
  onRefresh: () => void;
  onOpenFile: (params: { workspaceId: string; relativePath: string }) => void;
  disabledUserSkills?: readonly string[];
  onToggleUserSkill?: (skillName: string) => void;
}

// Opens the original file in the user's preferred external editor (falling back to OS default) without changing navigation.
export async function openWorkspaceExtensionFile(
  params: Parameters<typeof openInExternalEditor>[0],
): Promise<void> {
  try {
    await openInExternalEditor(params);
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.openDocsFailed");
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
        "inline-flex items-center rounded-md px-2 py-0.5 text-ui-xs font-medium",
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
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-ui-sm font-medium"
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
      </button>
      {expanded && (
        <ul className="flex flex-col gap-1.5 border-t border-border-subtle px-4 py-3 text-ui-xs">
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

// Renders one read-only project rule row with attribution badges and an optional external-file action.
function ProjectRuleRow({
  rule,
  onOpenFile,
}: {
  rule: ProjectRuleEntry;
  onOpenFile: (params: { workspaceId: string; relativePath: string }) => void;
}) {
  const { t } = useTranslation();
  const canOpen = Boolean(rule.workspaceId && rule.relativePath);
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
          <span className="truncate text-ui-base font-medium text-foreground">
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
        <div className="flex flex-wrap items-center gap-2 text-ui-xs text-muted-foreground">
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
          <p className="text-ui-xs text-destructive">{rule.diagnostic}</p>
        )}
      </div>
      {canOpen && (
        <span
          aria-hidden="true"
          className="inline-flex shrink-0 items-center gap-1 self-center text-ui-xs text-subtle-foreground"
        >
          <ExternalLink className="size-3.5" />
        </span>
      )}
    </div>
  );

  if (canOpen && rule.workspaceId && rule.relativePath) {
    const workspaceId = rule.workspaceId;
    const relativePath = rule.relativePath;
    return (
      <button
        type="button"
        data-testid={`rule-row-${rule.id}`}
        aria-label={`${rule.title} - ${t("extensions.openInExternalApp")}`}
        onClick={() => onOpenFile({ workspaceId, relativePath })}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-hover"
      >
        {content}
      </button>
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

// Renders one skill row with shadowing attribution, optional user-global disable toggle, and external-editor action.
function SkillRow({
  skill,
  disabled,
  onToggleUserSkill,
  onOpenFile,
}: {
  skill: SkillEntry;
  disabled: boolean;
  onToggleUserSkill?: (skillName: string) => void;
  onOpenFile: (params: { workspaceId: string; relativePath: string }) => void;
}) {
  const { t } = useTranslation();
  const canOpen = Boolean(skill.workspaceId && skill.relativePath);
  const canToggle = skill.scope === "user_global" && Boolean(onToggleUserSkill);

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
                "truncate text-ui-base font-medium",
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
            <p className="line-clamp-2 text-ui-sm text-muted-foreground">
              {skill.description}
            </p>
          )}
          <span className="truncate font-mono text-ui-xs text-subtle-foreground">
            {skill.displayPath ?? skill.sourceLabel}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {canToggle && onToggleUserSkill && (
          <Switch
            data-testid={`skill-toggle-${skill.name}`}
            checked={!disabled}
            onCheckedChange={() => onToggleUserSkill(skill.name)}
            aria-label={t("extensions.toggleUserSkillLabel", {
              name: skill.name,
            })}
          />
        )}
        {canOpen && skill.workspaceId && skill.relativePath && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`${skill.name} - ${t("extensions.openInExternalApp")}`}
            title={t("extensions.openInExternalApp")}
            onClick={() =>
              onOpenFile({
                workspaceId: skill.workspaceId as string,
                relativePath: skill.relativePath as string,
              })
            }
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
  snapshot,
  isFetching = false,
  onRefresh,
  onOpenFile,
  disabledUserSkills = [],
  onToggleUserSkill,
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
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("extensions.rulesAndSkillsTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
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

          <span className="text-ui-sm text-muted-foreground">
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
          <h2 className="text-ui-base font-medium text-foreground">
            {t("extensions.rulesSectionTitle")} ({filtered.rules.length})
          </h2>
          {snapshot.rulesTruncated && (
            <span className="text-ui-xs text-warning-surface-foreground">
              {t("extensions.rulesTruncatedHint")}
            </span>
          )}
        </div>
        <div className="flex flex-col divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
          {filtered.rules.length === 0 ? (
            <p className="px-4 py-5 text-ui-sm text-muted-foreground">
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
          <h2 className="text-ui-base font-medium text-foreground">
            {t("extensions.skillsSectionTitle")} ({filtered.skills.length})
          </h2>
          {snapshot.skillsTruncated && (
            <span className="text-ui-xs text-warning-surface-foreground">
              {t("extensions.skillsTruncatedHint")}
            </span>
          )}
        </div>
        <div className="flex flex-col divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
          {filtered.skills.length === 0 ? (
            <p className="px-4 py-5 text-ui-sm text-muted-foreground">
              {t("extensions.skillsEmpty")}
            </p>
          ) : (
            filtered.skills.map((skill) => (
              <SkillRow
                key={skill.id}
                skill={skill}
                disabled={
                  skill.scope === "user_global" &&
                  disabledUserSkillSet.has(skill.name)
                }
                onToggleUserSkill={onToggleUserSkill}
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
  const { workspaces } = useWorkspacesQuery();
  const selectedWorkspaceId = useNavigationStore(
    (state) => state.selectedExtensionsWorkspaceId,
  );
  const setSelectedWorkspaceId = useNavigationStore(
    (state) => state.setSelectedExtensionsWorkspaceId,
  );
  const defaultProviderId = useSettingsStore(
    (state) => state.settings.defaultProviderInstanceId,
  );
  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
  const setDisabledUserSkills = useSettingsStore(
    (state) => state.setDisabledUserSkills,
  );

  const { snapshot, isFetching, refresh } = useWorkspaceExtensions({
    workspaceId: selectedWorkspaceId,
    providerInstanceId: defaultProviderId ?? "claude",
  });

  return (
    <RulesAndSkillsSectionBody
      workspaces={workspaces}
      selectedWorkspaceId={selectedWorkspaceId}
      onSelectWorkspace={setSelectedWorkspaceId}
      snapshot={snapshot}
      isFetching={isFetching}
      onRefresh={() => void refresh()}
      onOpenFile={(params) => void openWorkspaceExtensionFile(params)}
      disabledUserSkills={disabledUserSkills}
      onToggleUserSkill={(skillName) =>
        void setDisabledUserSkills(
          toggleDisabledUserSkillList(disabledUserSkills, skillName),
        )
      }
    />
  );
}
